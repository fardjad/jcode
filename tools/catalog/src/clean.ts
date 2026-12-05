import { existsSync, lstatSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { gitExecutable, shortTempRoot } from "./isolation";
import { withFileLock } from "./primitives";

export type CleanOptions = {
  dryRun?: boolean;
  all?: boolean;
  guest?: string;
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

async function assertLockFree(lockPath: string): Promise<void> {
  if (!existsSync(lockPath)) return;
  try {
    await withFileLock(lockPath, async () => {});
  } catch {
    throw new Error(`refusing to clean caches while active lock is held: ${lockPath}`);
  }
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

async function cleanGuest(guest: string, dryRun: boolean, executable: string): Promise<void> {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/.test(guest)) {
    throw new Error(`invalid Multipass guest name: ${guest}`);
  }
  if (dryRun) return;
  const script =
    'rm -rf -- "$HOME/.local/share/jcode-multipass"/run-* /var/tmp/jcode-eval-* /var/tmp/jcode-accept-* /tmp/jcode-sdk-* /tmp/jc-*';
  const exec = Bun.spawnSync(
    [executable, "exec", guest, "--", "bash", "-euo", "pipefail", "-c", script],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (exec.exitCode !== 0) {
    throw new Error(`multipass guest cleanup failed (${guest}): ${exec.stderr.toString().trim()}`);
  }
  const purge = Bun.spawnSync([executable, "purge"], { stdout: "pipe", stderr: "pipe" });
  if (purge.exitCode !== 0) {
    throw new Error(`multipass purge failed: ${purge.stderr.toString().trim()}`);
  }
}

export async function cleanCatalog(root: string, options: CleanOptions = {}): Promise<CleanReport> {
  const dryRun = options.dryRun ?? false;
  const all = options.all ?? false;
  const maxTempAgeMs = options.maxTempAgeMs ?? 60 * 60 * 1000;
  const now = Date.now();
  const uid = process.getuid?.();

  if (all) {
    await assertLockFree(join(root, ".tools/worker-eval/build.lock"));
    await assertLockFree(join(root, ".tools/cargo-target/patch-validation/catalog.lock"));
  }

  const removed: CleanEntry[] = [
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
    ...collectMatchingChildren(join(root, ".tools/patch-tests"), "host", () => true),
    ...collectMatchingChildren(
      join(root, ".git/patch-worktrees"),
      "worktree",
      (name) => name.startsWith("preserved-"),
    ),
  ];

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

  if (all) {
    for (const rel of [".tools/cargo-target", ".patched-jcode/target", ".tools/worker-eval/worktree"]) {
      const full = join(root, rel);
      if (existsSync(full)) {
        removed.push({ path: full, bytes: entrySize(full), kind: "cache" });
      }
    }
  }

  if (!dryRun) {
    for (const entry of removed) {
      rmSync(entry.path, { recursive: true, force: true });
    }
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
    await cleanGuest(options.guest, dryRun, options.multipassExecutable ?? "multipass");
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
