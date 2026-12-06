import { existsSync, lstatSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { gitExecutable, shortTempRoot, withIsolatedEnv } from "./isolation";
import { stageMultipassClientCert } from "./multipass";
import { withFileLock } from "./primitives";

export type CleanOptions = {
  dryRun?: boolean;
  all?: boolean;
  guest?: string;
  clientHome?: string;
  multipassExecutable?: string;
  tempDirs?: string[];
  maxTempAgeMs?: number;
};

export type CleanEntry = {
  path: string;
  bytes: number;
  kind: "host" | "temp" | "worktree" | "cache" | "guest";
};

export type CleanReport = {
  dryRun: boolean;
  all: boolean;
  removed: CleanEntry[];
  totalBytes: number;
  worktreesPruned: boolean;
  guestCleaned?: string;
};

const TEMP_PREFIXES = [
  "jcode-eval-",
  "jcode-accept-",
  "jcode-sdk-",
  "jc-",
  "jcode-multipass-",
  "jcode-patches-",
];

function entrySize(path: string): number {
  let info;
  try {
    info = lstatSync(path);
  } catch {
    return 0;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) return info.size;
  let total = 0;
  let items;
  try {
    items = readdirSync(path);
  } catch {
    return 0;
  }
  for (const name of items) total += entrySize(join(path, name));
  return total;
}

function collectMatchingChildren(
  dir: string,
  kind: CleanEntry["kind"],
  filter: (name: string, fullPath: string) => boolean,
): CleanEntry[] {
  if (!existsSync(dir)) return [];
  const entries: CleanEntry[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (!filter(name, full)) continue;
    entries.push({ path: full, bytes: entrySize(full), kind });
  }
  return entries;
}

function defaultTempDirs(): string[] {
  const dirs = new Set<string>();
  for (const candidate of ["/var/tmp", "/tmp", shortTempRoot()]) {
    if (!existsSync(candidate)) continue;
    try {
      dirs.add(realpathSync(candidate));
    } catch {
      dirs.add(candidate);
    }
  }
  return [...dirs];
}

async function withExistingLocks<T>(lockPaths: string[], action: () => Promise<T>): Promise<T> {
  const existing = lockPaths.filter((path) => existsSync(path));
  const acquire = async (index: number): Promise<T> => {
    if (index >= existing.length) return await action();
    const lockPath = existing[index]!;
    try {
      return await withFileLock(lockPath, () => acquire(index + 1));
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Lock already held or unavailable:")) {
        throw new Error(`refusing to clean while active lock is held: ${lockPath}`);
      }
      throw error;
    }
  };
  return await acquire(0);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index++;
  }
  return `${value.toFixed(1)} ${units[index]}`;
}

async function cleanGuest(
  guest: string,
  dryRun: boolean,
  executable: string,
  clientHome?: string,
): Promise<void> {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/.test(guest)) {
    throw new Error(`invalid Multipass guest name: ${guest}`);
  }
  if (dryRun) return;
  await withIsolatedEnv(async (env) => {
    stageMultipassClientCert(clientHome, env.HOME!);
    const safeEnv: Record<string, string> = { PATH: env.PATH!, HOME: env.HOME!, TMPDIR: env.TMPDIR! };
    const script =
      'base="$HOME/.local/share/jcode-multipass"; mkdir -p "$base"; exec flock -n "$base/build.lock" bash -euo pipefail -c \'rm -rf -- "$1"/run-* /var/tmp/jcode-eval-* /var/tmp/jcode-accept-* /tmp/jcode-sdk-* /tmp/jc-*\' jcode "$base"';
    const exec = Bun.spawnSync(
      [executable, "exec", guest, "--", "bash", "-euo", "pipefail", "-c", script],
      { env: safeEnv, stdout: "pipe", stderr: "pipe" },
    );
    if (exec.exitCode !== 0) {
      throw new Error(`multipass guest cleanup failed (${guest}): ${exec.stderr.toString().trim()}`);
    }
    const purge = Bun.spawnSync([executable, "purge"], { env: safeEnv, stdout: "pipe", stderr: "pipe" });
    if (purge.exitCode !== 0) {
      throw new Error(`multipass purge failed: ${purge.stderr.toString().trim()}`);
    }
  });
}

export async function cleanCatalog(root: string, options: CleanOptions = {}): Promise<CleanReport> {
  const dryRun = options.dryRun ?? false;
  const all = options.all ?? false;
  const maxTempAgeMs = options.maxTempAgeMs ?? 60 * 60 * 1000;
  const now = Date.now();
  const uid = process.getuid?.();

  const workerEvalEntries: CleanEntry[] = [
    ...collectMatchingChildren(
      join(root, "customizations/workers/evals/results"),
      "host",
      (name) => name.startsWith("worker-eval-"),
    ),
    ...collectMatchingChildren(
      join(root, ".tools/worker-eval/multipass"),
      "host",
      (name) => name.startsWith("run-"),
    ),
    ...collectMatchingChildren(join(root, ".tools/worker-eval/builds"), "host", () => true),
    ...collectMatchingChildren(join(root, ".tools/worker-eval/provenance"), "host", () => true),
  ];

  const patchTestEntries: CleanEntry[] = collectMatchingChildren(
    join(root, ".tools/patch-tests"),
    "host",
    (name) => !name.endsWith(".lock"),
  );

  const removed: CleanEntry[] = [...workerEvalEntries, ...patchTestEntries];

  const tempDirs = options.tempDirs ?? defaultTempDirs();
  for (const tempDir of tempDirs) {
    removed.push(
      ...collectMatchingChildren(tempDir, "temp", (name, full) => {
        if (!TEMP_PREFIXES.some((prefix) => name.startsWith(prefix))) return false;
        try {
          const info = lstatSync(full);
          if (uid !== undefined && info.uid !== uid) return false;
          if (maxTempAgeMs > 0 && now - info.mtimeMs < maxTempAgeMs) return false;
          return true;
        } catch {
          return false;
        }
      }),
    );
  }

  let cleaningCargoTarget = false;
  let cleaningEvalWorktree = false;
  if (all) {
    for (const rel of [".tools/cargo-target", ".patched-jcode/target", ".tools/worker-eval/worktree"]) {
      const full = join(root, rel);
      if (existsSync(full)) {
        if (rel === ".tools/cargo-target") cleaningCargoTarget = true;
        if (rel === ".tools/worker-eval/worktree") cleaningEvalWorktree = true;
        removed.push({ path: full, bytes: entrySize(full), kind: "cache" });
      }
    }
  }

  if (!dryRun) {
    const locks: string[] = [];
    if (workerEvalEntries.length > 0 || cleaningEvalWorktree || cleaningCargoTarget) {
      locks.push(join(root, ".tools/worker-eval/build.lock"));
    }
    if (patchTestEntries.length > 0) {
      locks.push(join(root, ".tools/patch-tests/runner.lock"));
    }
    if (cleaningCargoTarget) {
      locks.push(
        join(root, ".tools/cargo-target/patch-validation/catalog.lock"),
        join(root, ".tools/cargo-target/upstream-learning/catalog.lock"),
      );
    }
    await withExistingLocks(locks, async () => {
      for (const entry of removed) {
        rmSync(entry.path, { recursive: true, force: true });
      }
    });
  }

  let worktreesPruned = false;
  if (!dryRun && existsSync(join(root, ".git"))) {
    const prune = Bun.spawnSync([gitExecutable(root), "-C", root, "worktree", "prune"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (prune.exitCode === 0) worktreesPruned = true;
  }

  if (options.guest) {
    await cleanGuest(options.guest, dryRun, options.multipassExecutable ?? "multipass", options.clientHome);
  }

  const totalBytes = removed.reduce((sum, entry) => sum + entry.bytes, 0);
  return {
    dryRun,
    all,
    removed,
    totalBytes,
    worktreesPruned,
    guestCleaned: options.guest,
  };
}

export function formatCleanReport(report: CleanReport): string {
  const verb = report.dryRun ? "Would remove" : "Removed";
  const lines: string[] = [];
  for (const entry of report.removed) {
    lines.push(`${verb} [${entry.kind}] ${entry.path} (${formatBytes(entry.bytes)})`);
  }
  if (report.guestCleaned) {
    lines.push(
      `${report.dryRun ? "Would clean" : "Cleaned"} Multipass guest ${report.guestCleaned} (run-* and temp dirs; build-cache preserved)`,
    );
  }
  if (report.worktreesPruned) {
    lines.push("Pruned stale git worktree metadata");
  }
  if (lines.length === 0) {
    return `${report.dryRun ? "Dry run: nothing" : "Nothing"} to clean.`;
  }
  lines.push(
    `Total: ${report.removed.length} path(s), ${formatBytes(report.totalBytes)}${report.dryRun ? " (dry run)" : ""}`,
  );
  return lines.join("\n");
}
