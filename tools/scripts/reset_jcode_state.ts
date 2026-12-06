#!/usr/bin/env bun
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const defaultRepoRoot = fileURLToPath(new URL("../..", import.meta.url));

const MANAGED_ASSET_LINKS: Record<string, true> = {
  "config.toml": true,
  plugins: true,
  "worker-blueprints": true,
  skills: true,
};

const EXACT_PRESERVED_FILES: Record<string, true> = {
  "config.private.toml": true,
  "auth.json": true,
  "openai-auth.json": true,
  "account-pool.json": true,
  "gemini_oauth.json": true,
  "antigravity_oauth.json": true,
  "google_credentials.json": true,
  "google_oauth.json": true,
  "composio_gmail.json": true,
  "mcp_oauth.json": true,
  "mcp-oauth.json": true,
};

const RUNTIME_EXACT_NAMES: Record<string, true> = {
  "jcode-tool-payloads": true,
  "jcode.sock": true,
  "jcode-debug.sock": true,
  "jcode-daemon.lock": true,
  "jcode.reload": true,
};

const RUNTIME_PREFIXES = [
  "jcode-await-",
  "jcode-agentgrep-",
  "jcode-swarm-",
];

export type ResetOptions = {
  home?: string;
  jcodeDir?: string;
  runtimeDir?: string;
  taskDir?: string;
  repoRoot?: string;
  dryRun?: boolean;
  force?: boolean;
  checkRunning?: () => boolean;
};

export type ResetReport = {
  dryRun: boolean;
  jcodeDir: string;
  runtimeDir: string;
  taskDir: string;
  kept: string[];
  removed: string[];
  totalRemovedBytes: number;
};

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

function safeRealpath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function isManagedAssetSymlink(entryPath: string, name: string, customRoot: string | undefined): boolean {
  if (!MANAGED_ASSET_LINKS[name] || !customRoot) return false;
  let info;
  try {
    info = lstatSync(entryPath);
  } catch {
    return false;
  }
  if (!info.isSymbolicLink()) return false;
  const resolved = safeRealpath(entryPath);
  if (!resolved) return false;
  const rel = relative(customRoot, resolved);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function isAuthOrKeyFile(name: string): boolean {
  if (EXACT_PRESERVED_FILES[name]) return true;
  if (name.endsWith("_oauth_usage.json")) return false;
  if (name.endsWith(".env")) return true;
  if (/(^|[-_])(auth|oauth|credentials)([-_.]|$)/i.test(name) && name.endsWith(".json")) return true;
  if (/^muse/i.test(name) && name.endsWith(".json")) return true;
  return false;
}

function isRepoCheckout(entryPath: string, repoRealpath: string | undefined): boolean {
  if (!repoRealpath) return false;
  const resolved = safeRealpath(entryPath);
  return resolved === repoRealpath;
}

export function resolveRuntimeDir(env: NodeJS.ProcessEnv = process.env): string {
  const jcodeRuntime = nonEmpty(env.JCODE_RUNTIME_DIR);
  if (jcodeRuntime) return jcodeRuntime;
  const xdgRuntime = nonEmpty(env.XDG_RUNTIME_DIR);
  if (xdgRuntime) return xdgRuntime;
  const macTmp = process.platform === "darwin" ? nonEmpty(env.TMPDIR) : undefined;
  if (macTmp) return macTmp;
  const discriminator = process.getuid ? String(process.getuid()) : (nonEmpty(env.USER) ?? "user");
  return join(tmpdir(), `jcode-${discriminator}`);
}

export function resolveTaskDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(nonEmpty(env.TMPDIR) ?? tmpdir(), "jcode-bg-tasks");
}

function defaultCheckRunning(): boolean {
  try {
    const pgrep = Bun.spawnSync(["pgrep", "-x", "jcode"], { stdout: "pipe", stderr: "pipe" });
    return pgrep.exitCode === 0 && pgrep.stdout.toString().trim().length > 0;
  } catch {
    return false;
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

export function resetJcodeState(options: ResetOptions = {}): ResetReport {
  const dryRun = options.dryRun ?? false;
  const force = options.force ?? false;
  const home = resolve(nonEmpty(options.home) ?? homedir());
  const jcodeDir = resolve(nonEmpty(options.jcodeDir) ?? nonEmpty(process.env.JCODE_HOME) ?? join(home, ".jcode"));
  const runtimeDir = resolve(nonEmpty(options.runtimeDir) ?? resolveRuntimeDir());
  const taskDir = resolve(nonEmpty(options.taskDir) ?? resolveTaskDir());
  const repoRoot = resolve(nonEmpty(options.repoRoot) ?? defaultRepoRoot);
  const repoRealpath = safeRealpath(repoRoot);
  const customRoot = safeRealpath(join(repoRoot, "customizations"));

  const isRunning = options.checkRunning ?? defaultCheckRunning;
  if (!force && isRunning()) {
    throw new Error("refusing to reset jcode state while a jcode process is running (pass --force to override)");
  }

  const kept: string[] = [];
  const removed: string[] = [];
  let totalRemovedBytes = 0;

  const removePath = (target: string) => {
    totalRemovedBytes += entrySize(target);
    removed.push(target);
    if (!dryRun) {
      rmSync(target, { recursive: true, force: true });
    }
  };

  if (existsSync(jcodeDir)) {
    for (const name of readdirSync(jcodeDir).sort()) {
      const full = join(jcodeDir, name);
      if (
        isRepoCheckout(full, repoRealpath) ||
        isManagedAssetSymlink(full, name, customRoot) ||
        isAuthOrKeyFile(name)
      ) {
        kept.push(full);
        continue;
      }
      removePath(full);
    }
    if (!dryRun) {
      mkdirSync(jcodeDir, { recursive: true, mode: 0o700 });
    }
  }

  if (existsSync(runtimeDir)) {
    for (const name of readdirSync(runtimeDir).sort()) {
      if (RUNTIME_EXACT_NAMES[name] || RUNTIME_PREFIXES.some((prefix) => name.startsWith(prefix))) {
        removePath(join(runtimeDir, name));
      }
    }
  }

  if (existsSync(taskDir)) {
    removePath(taskDir);
  }

  return {
    dryRun,
    jcodeDir,
    runtimeDir,
    taskDir,
    kept,
    removed,
    totalRemovedBytes,
  };
}

export function formatResetReport(report: ResetReport): string {
  const lines: string[] = [];
  lines.push(`jcode dir: ${report.jcodeDir}`);
  lines.push(`runtime dir: ${report.runtimeDir}`);
  lines.push(`task dir: ${report.taskDir}`);
  lines.push(`Preserved (${report.kept.length}):`);
  for (const path of report.kept) lines.push(`  keep   ${path}`);
  lines.push(`${report.dryRun ? "Would remove" : "Removed"} (${report.removed.length}, ${formatBytes(report.totalRemovedBytes)}):`);
  for (const path of report.removed) lines.push(`  remove ${path}`);
  if (report.dryRun) lines.push("Dry run: no files were modified.");
  return lines.join("\n");
}

function parseCliArgs(argv: string[]) {
  let dryRun = false;
  let force = false;
  let yes = false;
  for (const arg of argv) {
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--force") force = true;
    else if (arg === "--yes" || arg === "-y") yes = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(`Reset local jcode state while preserving repo symlinks, config.private.toml, auth/keys, and the repo checkout.

Usage: bun tools/scripts/reset_jcode_state.ts [--dry-run] [--yes] [--force]`);
      process.exit(0);
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  return { dryRun, force, yes };
}

if (import.meta.main) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    if (!args.dryRun && !args.yes) {
      const preview = resetJcodeState({ dryRun: true, force: args.force });
      console.log(formatResetReport(preview));
      if (preview.removed.length === 0) {
        process.exit(0);
      }
      if (!process.stdin.isTTY) {
        throw new Error("refusing destructive reset without --yes in non-interactive mode");
      }
      const answer = prompt("Proceed with deleting the paths listed above? [y/N] ");
      if (!answer || !/^y(es)?$/i.test(answer.trim())) {
        console.log("Aborted.");
        process.exit(1);
      }
    }
    const report = resetJcodeState({ dryRun: args.dryRun, force: args.force });
    console.log(formatResetReport(report));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
