import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { atomicWrite, withFileLock } from "./primitives";

export const NEXTEST_VERSION = "0.9.149";
const RELEASES_URL = "https://get.nexte.st/releases.json";
const USER_AGENT = "jcode-nextest-bootstrap/1.0";

export type Output = (text: string) => void;

/** Execute a command while forwarding output as it arrives. */
export async function runCommand(args: string[], options: { cwd: string; env: Record<string, string>; output?: Output; lockFds?: number[] }): Promise<{ code: number; stdout: string }> {
  const stdio: ["ignore", "pipe", "pipe", ...("ignore" | number)[]] = ["ignore", "pipe", "pipe"];
  if (process.platform !== "win32") for (const fd of options.lockFds ?? []) {
    if (!Number.isSafeInteger(fd) || fd < 3) throw new Error(`invalid lock descriptor: ${fd}`);
    while (stdio.length <= fd) stdio.push("ignore");
    stdio[fd] = fd;
  }
  const child = Bun.spawn(args, { cwd: options.cwd, env: options.env, stdio });
  let stdout = "";
  const pump = async (stream: ReadableStream<Uint8Array>, isStdout: boolean) => {
    const decoder = new TextDecoder();
    for await (const bytes of stream) {
      const text = decoder.decode(bytes, { stream: true });
      if (isStdout) stdout += text;
      (isStdout ? process.stdout : process.stderr).write(text);
      options.output?.(text);
    }
    const tail = decoder.decode();
    if (tail) {
      if (isStdout) stdout += tail;
      (isStdout ? process.stdout : process.stderr).write(tail);
      options.output?.(tail);
    }
  };
  await Promise.all([pump(child.stdout, true), pump(child.stderr, false)]);
  return { code: await child.exited, stdout };
}

export function nextestTarget(platform = process.platform, arch = process.arch): string {
  const machine = arch === "x64" ? "x86_64" : arch === "arm64" ? "aarch64" : arch;
  if (!["x86_64", "aarch64"].includes(machine)) throw new Error(`unsupported cargo-nextest platform: ${platform} ${arch}`);
  if (platform === "darwin") return "universal-apple-darwin";
  if (platform === "linux") {
    let libc = "";
    try {
      const ldd = Bun.spawnSync(["ldd", "--version"], { stdout: "pipe", stderr: "pipe" });
      libc = `${ldd.stdout.toString()} ${ldd.stderr.toString()}`.toLowerCase();
    } catch { /* The GNU target is the legacy fallback when ldd is unavailable. */ }
    return `${machine}-unknown-linux-${libc.includes("musl") ? "musl" : "gnu"}`;
  }
  throw new Error(`unsupported cargo-nextest platform: ${platform} ${arch}`);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
export function findNextestAsset(document: unknown, target: string): { url: string; sha256: string } {
  const doc = record(document);
  const version = record(record(record(record(record(record(doc?.projects)?.["cargo-nextest"])?.ranges)?.["0.9"])?.versions)?.[NEXTEST_VERSION]);
  const candidates: unknown = doc?.projects ? version?.locations ?? [] : Array.isArray(document) ? document : doc?.releases ?? [];
  if (!Array.isArray(candidates)) throw new Error("invalid nextest release metadata");
  for (const item of candidates) {
    const release = record(item);
    if (!release || (release.version !== undefined && String(release.version) !== NEXTEST_VERSION)) continue;
    const assets = release.assets ?? [release];
    if (!Array.isArray(assets)) continue;
    for (const entry of assets) {
      const asset = record(entry);
      if (!asset || asset.target !== target) continue;
      const url = asset.url ?? asset.download_url;
      const checksum = asset.sha256 ?? asset.checksum ?? record(asset.checksums)?.sha256;
      if (typeof url === "string" && typeof checksum === "string") {
        const sha256 = checksum.replace(/^sha256:/, "").toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error("invalid cargo-nextest checksum");
        return { url, sha256 };
      }
    }
  }
  throw new Error(`no cargo-nextest ${NEXTEST_VERSION} asset for ${target}`);
}

async function fetchChecked(url: string, timeout: number): Promise<Response> {
  const response = await fetch(url, { headers: { "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(timeout) });
  if (!response.ok) throw new Error(`download failed (${response.status}): ${url}`);
  return response;
}

/** Extract only the executable from the downloaded tar.gz archive. */
export async function extractNextestExecutable(data: Uint8Array, executable: string): Promise<Uint8Array> {
  const entries = await new Bun.Archive(data).files();
  const matches = [...entries].filter(([name]) => !name.startsWith("/") && !name.split("/").includes("..") && basename(name) === executable);
  if (matches.length !== 1) throw new Error("cargo-nextest archive must contain exactly one safe executable");
  return new Uint8Array(await matches[0]![1].arrayBuffer());
}

export async function ensureNextest(root: string, env: Record<string, string>): Promise<string> {
  const target = nextestTarget();
  const executable = "cargo-nextest";
  const cached = join(root, ".tools", "nextest", NEXTEST_VERSION, target, executable);
  return withFileLock(`${cached}.lock`, async () => {
    if (!existsSync(cached)) {
      const asset = findNextestAsset(await (await fetchChecked(RELEASES_URL, 30_000)).json(), target);
      const data = new Uint8Array(await (await fetchChecked(asset.url, 120_000)).arrayBuffer());
      const actual = createHash("sha256").update(data).digest("hex");
      if (actual !== asset.sha256) throw new Error(`cargo-nextest checksum mismatch: expected ${asset.sha256}, got ${actual}`);
      await atomicWrite(cached, await extractNextestExecutable(data, executable), 0o755);
    }
    const result = Bun.spawnSync([cached, "--version"], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
    const reported = result.stdout.toString().trim();
    const words = reported.split(/\s+/);
    if (result.exitCode !== 0 || words[0] !== "cargo-nextest" || words[1] !== NEXTEST_VERSION) {
      throw new Error(`cached cargo-nextest reports unexpected version: ${reported}`);
    }
    return cached;
  });
}

export function exclusionsPath(root: string, base: string): string {
  return join(root, ".tools", "nextest", "exclusions", `${base}.json`);
}

type Exclusions = { base_commit: string; nextest_version: string; failed_tests: string[] };
function validateNames(value: unknown): string[] {
  if (!Array.isArray(value) || value.some(v => typeof v !== "string" || !v || v.trim() !== v || /[\x00-\x1f]/.test(v)) || JSON.stringify(value) !== JSON.stringify([...new Set(value)].sort())) {
    throw new Error("failed_tests must contain sorted unique non-empty test names");
  }
  return value;
}

export async function loadExclusions(root: string, base: string): Promise<Exclusions | null> {
  const path = exclusionsPath(root, base);
  if (!existsSync(path)) return null;
  try {
    const data = JSON.parse(await readFile(path, "utf8"));
    if (!data || typeof data !== "object") throw new Error("expected object");
    if (data.base_commit !== base || data.nextest_version !== NEXTEST_VERSION) return null;
    validateNames(data.failed_tests);
    return { base_commit: data.base_commit, nextest_version: data.nextest_version, failed_tests: data.failed_tests };
  } catch (error) {
    throw new Error(`invalid nextest exclusions ${path}`, { cause: error });
  }
}

export async function saveExclusions(root: string, base: string, failedTests: string[]): Promise<void> {
  const payload: Exclusions = { base_commit: base, nextest_version: NEXTEST_VERSION, failed_tests: validateNames([...new Set(failedTests)].sort()) };
  await atomicWrite(exclusionsPath(root, base), `${JSON.stringify(payload, null, 2)}\n`);
}

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
function decodeXml(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|apos|#x[0-9a-f]+|#[0-9]+);/gi, (_, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower in XML_ENTITIES) return XML_ENTITIES[lower]!;
    const cp = lower.startsWith("#x") ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1), 10);
    return String.fromCodePoint(cp);
  });
}

/** Extract failed test names from cargo-nextest JUnit XML output. */
export function parseJUnitFailures(xml: string): string[] {
  if (!/<testsuites?\b/.test(xml)) throw new Error("invalid JUnit XML document");
  const found = new Set<string>();
  for (const match of xml.matchAll(/<testcase\b([^>]*)>([\s\S]*?)<\/testcase>/g)) {
    const [, attrs = "", body = ""] = match;
    if (!/<(?:failure|error)\b/.test(body)) continue;
    const nameMatch = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(attrs);
    const name = decodeXml(nameMatch?.[1] ?? nameMatch?.[2] ?? "");
    if (!name || name.trim() !== name || /[\x00-\x1f]/.test(name)) throw new Error("JUnit failure has invalid test name");
    found.add(name);
  }
  const hasFailureCount = [...xml.matchAll(/<testsuites?\b[^>]*\b(?:failures|errors)\s*=\s*"(\d+)"/g)].some(m => Number(m[1]) > 0);
  if (!found.size && hasFailureCount) throw new Error("JUnit reports failures but no usable failed test names");
  return [...found].sort();
}

export async function runNextest(root: string, worktree: string, base: string, mode: "test" | "learn", env: Record<string, string>, output?: Output, lockFds?: number[]): Promise<string[]> {
  const binary = await ensureNextest(root, env);
  const exclusions = mode === "learn" ? [] : (await loadExclusions(root, base))?.failed_tests ?? [];
  const args = [binary, "nextest", "run", "--manifest-path", join(worktree, "Cargo.toml"), "--config-file", join(root, "nextest.toml"), "--profile", "compat", "--lib", "--bin", "jcode"];
  if (exclusions.length) args.push("--filterset", exclusions.map(name => `not test(=${name.replace(/[\\/),]/g, "\\$&")})`).join(" and "));
  const report = join(worktree, "target", "nextest", "compat", "junit.xml");
  const targetReport = join(env.CARGO_TARGET_DIR!, "nextest", "compat", "junit.xml");
  await rm(report, { force: true });
  if (targetReport !== report) await rm(targetReport, { force: true });
  const result = await runCommand(args, { cwd: worktree, env: { ...env, JCODE_DEV_FEATURE_PROFILE: "minimal" }, output, lockFds });
  if (targetReport !== report && existsSync(targetReport)) {
    await mkdir(join(worktree, "target", "nextest", "compat"), { recursive: true });
    await copyFile(targetReport, report);
  }
  if (mode === "test") {
    if (result.code !== 0) throw new Error(`compatibility test failed in ${worktree}; JUnit report: ${report}`);
    return [];
  }
  let learned: string[];
  try { learned = parseJUnitFailures(await readFile(report, "utf8")); }
  catch (error) { throw new Error(`cannot read JUnit report ${report}`, { cause: error }); }
  if (result.code !== 0 && learned.length === 0) throw new Error("nextest failed but JUnit contains no failed tests");
  return learned;
}
