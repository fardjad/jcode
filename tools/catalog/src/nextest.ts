import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { validationWords } from "./metadata";
import { atomicWrite, withFileLock } from "./primitives";

export const NEXTEST_VERSION = "0.9.149";
export const NEXTEST_NO_TESTS = 4;
const BUILD_FAILED = 101; // nextest's exit code for a failed test build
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

type Exclusions = { base_commit: string; nextest_version: string; failed_tests: string[]; uncompilable_packages?: string[] };
function validateNames(value: unknown, field = "failed_tests"): string[] {
  if (!Array.isArray(value) || value.some(v => typeof v !== "string" || !v || v.trim() !== v || /[\x00-\x1f]/.test(v)) || JSON.stringify(value) !== JSON.stringify([...new Set(value)].sort())) {
    throw new Error(`${field} must contain sorted unique non-empty names`);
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
    const payload: Exclusions = { base_commit: data.base_commit, nextest_version: data.nextest_version, failed_tests: validateNames(data.failed_tests) };
    if (data.uncompilable_packages !== undefined) payload.uncompilable_packages = validateNames(data.uncompilable_packages, "uncompilable_packages");
    return payload;
  } catch (error) {
    throw new Error(`invalid nextest exclusions ${path}`, { cause: error });
  }
}

export async function saveExclusions(root: string, base: string, failedTests: string[], uncompilablePackages: string[] = []): Promise<void> {
  const payload: Exclusions = { base_commit: base, nextest_version: NEXTEST_VERSION, failed_tests: validateNames([...new Set(failedTests)].sort()) };
  if (uncompilablePackages.length) payload.uncompilable_packages = validateNames([...new Set(uncompilablePackages)].sort(), "uncompilable_packages");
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
  for (const match of xml.matchAll(/<testcase\b((?:[^>"']|"[^"]*"|'[^']*')*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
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

class NextestBuildError extends Error {}

export type LearningPackage = { name: string; bins?: readonly string[]; lib?: boolean; tests?: boolean; features?: readonly string[] };

export function nextestRunArgs(binary: string, root: string, worktree: string, options: { retries?: number } = {}): string[] {
  const args = [binary, "nextest", "run", "--manifest-path", join(worktree, "Cargo.toml"), "--config-file", join(root, "nextest.toml"), "--profile", "compat"];
  if (options.retries !== undefined) args.push("--retries", String(options.retries));
  return args;
}

function testMatcher(name: string, exact: boolean): string {
  // An explicit substring prefix keeps leading matcher sigils and spaces literal.
  const prefix = exact ? "=" : /^[=~#\s]/.test(name) ? "~" : "";
  return `test(${prefix}${name.replace(/[\\/),]/g, "\\$&")})`;
}

function union(matchers: string[]): string {
  return matchers.length === 1 ? matchers[0]! : `(${matchers.join(" | ")})`;
}

export function validationNextestArgs(command: string, exclusions: readonly string[]): string[] {
  const words = validationWords(command).slice(2);
  const args: string[] = [], filters: string[] = [];
  let exact = false, afterDelimiter = false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (word === "--" && !afterDelimiter) { afterDelimiter = true; continue; }
    if (word === "--exact") { exact = true; continue; }
    if (!word.startsWith("-")) { filters.push(word); continue; }
    if (!afterDelimiter) {
      if (["--lib", "--bins", "--tests", "--all-targets"].includes(word)) { args.push(word); continue; }
      const equals = word.indexOf("=");
      const flag = equals < 0 ? word : word.slice(0, equals);
      if (["-p", "--package", "--bin", "--features", "-F", "--test"].includes(flag)) {
        const value = equals < 0 ? words[++i] : word.slice(equals + 1);
        if (!value || value.startsWith("-")) throw new Error(`missing value for ${flag} in validation: ${command}`);
        args.push(flag, value);
        continue;
      }
    }
    throw new Error(`unsupported cargo test validation flag ${word}: ${command}`);
  }
  const selected = filters.map(name => name ? testMatcher(name, exact) : exact ? "none()" : "all()");
  const skipped = exclusions.filter(name => !exact || !filters.includes(name)).map(name => testMatcher(name, true));
  const clauses = [];
  if (selected.length) clauses.push(union(selected));
  if (skipped.length) clauses.push(`not ${union(skipped)}`);
  if (clauses.length) args.push("--filterset", clauses.join(" and "));
  return [...args, "--no-tests=fail"];
}

export async function runNextest(root: string, worktree: string, base: string, mode: "test" | { learnPackages: readonly LearningPackage[] }, env: Record<string, string>, output?: Output, lockFds?: number[]): Promise<string[]> {
  const binary = await ensureNextest(root, env);
  const exclusions = mode === "test" ? (await loadExclusions(root, base))?.failed_tests ?? [] : [];
  // The compat profile retries transient validation flakes. Learning must see
  // first-attempt failures, or a clean-upstream failure that passes a retry is
  // silently absent from the learned exclusions.
  const args = nextestRunArgs(binary, root, worktree, mode === "test" ? {} : { retries: 0 });
  if (mode === "test") args.push("--lib", "--bin", "jcode");
  else {
    const packages = mode.learnPackages;
    args.push(...packages.flatMap(pkg => ["-p", pkg.name]));
    // Cargo --tests already includes library tests and works for binary-only packages.
    if (packages.some(pkg => pkg.tests)) args.push("--tests");
    else if (packages.some(pkg => pkg.lib)) args.push("--lib");
    for (const bin of new Set(packages.flatMap(pkg => pkg.bins ?? []))) args.push("--bin", bin);
    const features = new Set(packages.flatMap(pkg => (pkg.features ?? []).map(feature => feature.includes("/") ? feature : `${pkg.name}/${feature}`)));
    if (features.size) args.push("--features", [...features].join(","));
  }
  if (exclusions.length) args.push("--filterset", exclusions.map(name => `not ${testMatcher(name, true)}`).join(" and "));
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
  catch (error) {
    if (result.code === BUILD_FAILED && (error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new NextestBuildError(`nextest could not build tests for ${mode.learnPackages.map(pkg => pkg.name).join(", ")}`, { cause: error });
    }
    throw new Error(`cannot read JUnit report ${report}`, { cause: error });
  }
  if (result.code !== 0 && learned.length === 0) throw new Error("nextest failed but JUnit contains no failed tests");
  return learned;
}

export async function learnNextest(root: string, worktree: string, base: string, packages: readonly LearningPackage[], env: Record<string, string>, lockFds?: number[]): Promise<{ failedTests: string[]; uncompilablePackages: string[] }> {
  const run = (learnPackages: readonly LearningPackage[]) => runNextest(root, worktree, base, { learnPackages }, env, undefined, lockFds);
  try {
    return { failedTests: await run(packages), uncompilablePackages: [] };
  } catch (error) {
    if (!(error instanceof NextestBuildError)) throw error;
    if (packages.length < 2 && (!packages[0]?.tests || !packages[0].lib)) throw error;
    if (packages.length > 1) console.warn("warning: combined upstream test build failed without JUnit; retrying each package separately");
  }
  const failedTests = new Set<string>();
  const uncompilablePackages: string[] = [];
  for (const pkg of packages) {
    console.log(`learning upstream exclusions for ${pkg.name}`);
    if (packages.length > 1) {
      try {
        for (const failure of await run([pkg])) failedTests.add(failure);
        continue;
      } catch (error) {
        if (!(error instanceof NextestBuildError)) throw error;
      }
    }
    if (pkg.tests && pkg.lib) {
      console.warn(`warning: retrying upstream package ${pkg.name} without --tests`);
      try {
        for (const failure of await run([{ ...pkg, tests: false }])) failedTests.add(failure);
        continue;
      } catch (error) {
        if (!(error instanceof NextestBuildError)) throw error;
      }
    }
    console.warn(`warning: upstream package ${pkg.name} could not build tests; no JUnit report`);
    uncompilablePackages.push(pkg.name);
  }
  if (uncompilablePackages.includes("jcode")) throw new Error("cannot learn upstream exclusions without a JUnit report for jcode");
  return { failedTests: [...failedTests].sort(), uncompilablePackages };
}
