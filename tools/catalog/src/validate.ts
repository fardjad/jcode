import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { withIsolatedEnv } from "./isolation";
import { atomicWrite, withFileLock } from "./primitives";
import { resolveBase } from "./sdk";
import { dependencyOrder, discoverPatches, checkCatalog, type Patch } from "./patches";
import { git, prepareWorktree } from "./worktree";
import { ensureNextest, exclusionsPath, learnNextest, loadExclusions, NEXTEST_NO_TESTS, NEXTEST_VERSION, nextestRunArgs, runCommand, runNextest, saveExclusions, validationNextestArgs, type LearningPackage, type Output } from "./nextest";
import { isRustTest, validationWords } from "./metadata";

function assertClean(worktree: string, base?: string): void {
  if (git(worktree, ["status", "--porcelain", "--untracked-files=no"])) throw new Error(`validation requires clean tracked source: ${worktree}`);
  if (base && git(worktree, ["rev-parse", "HEAD"]) !== base) throw new Error(`upstream learning requires clean base ${base}: ${worktree}`);
}

export async function runValidations(root: string, worktree: string, base: string, patches: Patch[], env: Record<string, string>, output?: Output, lockFds?: number[]): Promise<void> {
  const exclusions = (await loadExclusions(root, base))?.failed_tests ?? [];
  let binary: string | undefined;
  for (const patch of patches) {
    for (const command of patch.metadata.commands) {
      const rust = isRustTest(command);
      const heading = `validating ${patch.name}: ${command}\n`;
      process.stdout.write(heading); output?.(heading);
      let args = ["bash", "-c", command];
      if (rust) {
        const translated = validationNextestArgs(command, exclusions);
        binary ??= await ensureNextest(root, env);
        args = [...nextestRunArgs(binary, root, worktree), ...translated];
      }
      // Run each validation command in its own disposable HOME/JCODE_HOME so
      // persistent test artifacts from earlier commands (such as hotkey or
      // model-picker usage files) cannot pollute later commands.
      const result = await withIsolatedEnv(commandEnv => {
        const merged: Record<string, string> = { ...env, HOME: commandEnv.HOME, JCODE_HOME: commandEnv.JCODE_HOME, XDG_CONFIG_HOME: commandEnv.XDG_CONFIG_HOME, XDG_CACHE_HOME: commandEnv.XDG_CACHE_HOME, XDG_DATA_HOME: commandEnv.XDG_DATA_HOME, XDG_STATE_HOME: commandEnv.XDG_STATE_HOME, XDG_RUNTIME_DIR: commandEnv.XDG_RUNTIME_DIR, JCODE_RUNTIME_DIR: commandEnv.JCODE_RUNTIME_DIR, TMPDIR: commandEnv.TMPDIR, TMP: commandEnv.TMP, TEMP: commandEnv.TEMP };
        if (rust) merged.JCODE_DEV_FEATURE_PROFILE = "minimal";
        return runCommand(args, { cwd: worktree, env: merged, output, lockFds });
      });
      if (result.code !== 0) {
        const reason = rust && result.code === NEXTEST_NO_TESTS ? "no tests executed; nextest exit 4" : `exit ${result.code}`;
        throw new Error(`validation failed in ${patch.name}: ${command} (${reason})`);
      }
    }
  }
}

async function perform(root: string, base: string, catalog: Patch[], target: Patch | undefined, compatEach: boolean, output?: Output, runnerFd?: number): Promise<void> {
  const purpose = "patch-validation";
  const cargoTarget = join(root, ".tools", "cargo-target", purpose);
  await withFileLock(join(cargoTarget, "catalog.lock"), fd => withIsolatedEnv(async env => {
    env.CARGO_TARGET_DIR = cargoTarget;
    env.JCODE_CATALOG_ROOT = root;
    const lockFds = runnerFd === undefined ? [fd] : [fd, runnerFd];
    const closure = target ? await dependencyOrder(root, target.name) : catalog;
    const worktree = await prepareWorktree(root, "patch-validation", base, closure, undefined, lockFds);
    assertClean(worktree);
    const checked = await runCommand(["cargo", "check", "--workspace", "--tests"], { cwd: worktree, env, output, lockFds });
    if (checked.code !== 0) throw new Error(`cargo check failed in ${worktree}`);
    await runValidations(root, worktree, base, target ? [target] : catalog, env, output, lockFds);
    if (!target || compatEach) await runNextest(root, worktree, base, "test", env, output, lockFds);
  }));
}

export async function validateStack(root: string): Promise<void> {
  root = resolve(root);
  await checkCatalog(root);
  await perform(root, resolveBase(root), await discoverPatches(root), undefined, true);
}

function selectPatch(root: string, catalog: Patch[], value: string): Patch {
  const name = basename(value);
  if (value !== name && value !== `patches/${name}` && resolve(value) !== resolve(root, "patches", name)) throw new Error(`patch must be under patches: ${value}`);
  const patch = catalog.find(item => item.name === name);
  if (!patch) throw new Error(`unknown patch: ${value}`);
  return patch;
}

export async function testPatch(root: string, patch: string, options: { compatEach?: boolean } = {}): Promise<void> {
  root = resolve(root);
  await checkCatalog(root);
  const catalog = await discoverPatches(root);
  await perform(root, resolveBase(root), catalog, selectPatch(root, catalog, patch), options.compatEach ?? false);
}

function fileHash(path: string): string | null {
  return existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : null;
}

async function rustcVersion(root: string): Promise<string> {
  return await withIsolatedEnv(async env => {
    const result = Bun.spawnSync(["rustc", "-Vv"], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(`rustc -Vv failed: ${result.stderr.toString().trim()}`);
    return result.stdout.toString().trim();
  });
}

export async function validationIdentity(root: string, name: string, base: string, rustc?: string): Promise<string> {
  const closure = await dependencyOrder(root, name);
  const resolvedRustc = rustc ?? await rustcVersion(root);
  const identity = { schema: 3, base, patches: closure.map(patch => [patch.name, fileHash(patch.path)]), rustc: resolvedRustc, exclusions: fileHash(exclusionsPath(root, base)), nextest: NEXTEST_VERSION, config: fileHash(join(root, "nextest.toml")) };
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

type Result = { status: "pass" | "fail" | "running" | "stale"; fingerprint: string; blob?: string | null; compat_each?: boolean; log?: string; started?: number; finished?: number };
type Results = Record<string, Result>;
async function loadResults(path: string): Promise<Results> {
  if (!existsSync(path)) return {};
  try {
    const data: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data) || Object.values(data).some(value => !value || typeof value !== "object" || Array.isArray(value))) throw new Error("expected result records");
    return data as Results;
  } catch (error) { throw new Error(`invalid results ${path}`, { cause: error }); }
}

export function shouldSkip(record: Result | undefined, blob: string | null, fingerprint: string, options: { force?: boolean; compatEach?: boolean }): boolean {
  return !options.force && record?.status === "pass" && record.blob === blob && record.fingerprint === fingerprint && (!options.compatEach || record.compat_each === true);
}

export async function testAll(root: string, options: { only?: string[]; force?: boolean; compatEach?: boolean } = {}): Promise<void> {
  root = resolve(root);
  await withFileLock(join(root, ".tools", "patch-tests", "runner.lock"), async runnerFd => {
    const base = resolveBase(root);
    await checkCatalog(root);
    const catalog = await discoverPatches(root);
    const selected = options.only?.length ? [...new Set(options.only.map(name => selectPatch(root, catalog, name)))].sort((a, b) => a.name.localeCompare(b.name)) : catalog;
    const directory = join(root, ".tools", "patch-tests", base);
    await mkdir(directory, { recursive: true });
    const path = join(directory, "results.json"), results = await loadResults(path);
    const save = () => atomicWrite(path, `${JSON.stringify(results, null, 2)}\n`);
    const initialRustc = await rustcVersion(root);
    const fingerprints = new Map(await Promise.all(catalog.map(async patch => [patch.name, await validationIdentity(root, patch.name, base, initialRustc)] as const)));
    const current = async () => {
      if (resolveBase(root) !== base) return false;
      const now = await discoverPatches(root);
      if (now.length !== catalog.length || now.some((patch, i) => patch.name !== catalog[i]?.name)) return false;
      const currentRustc = await rustcVersion(root);
      for (const patch of now) if (await validationIdentity(root, patch.name, base, currentRustc) !== fingerprints.get(patch.name)) return false;
      return true;
    };
    if (!options.only?.length) {
      const fingerprint = createHash("sha256").update(JSON.stringify([...fingerprints])).digest("hex");
      if (options.force || results.__full_stack__?.status !== "pass" || results.__full_stack__.fingerprint !== fingerprint) {
        results.__full_stack__ = { status: "fail", fingerprint };
        await save();
        await perform(root, base, catalog, undefined, true, undefined, runnerFd);
        if (!await current()) throw new Error("full-stack inputs changed during validation, stop and rerun");
        results.__full_stack__.status = "pass";
        await save();
      }
    } else console.log("full-stack gate was not run (--only targeted run)");
    let failed = false;
    for (const [index, patch] of selected.entries()) {
      const fingerprint = fingerprints.get(patch.name)!;
      const blob = fileHash(patch.path);
      if (shouldSkip(results[patch.name], blob, fingerprint, options)) continue;
      if (resolveBase(root) !== base || await validationIdentity(root, patch.name, base) !== fingerprint) throw new Error("validation inputs changed before launch, stop and rerun");
      const log = join(directory, `${patch.name.replace(/\.patch$/, "")}.log`);
      writeFileSync(log, "");
      const record: Result = results[patch.name] = { status: "running", fingerprint, blob, compat_each: !!options.compatEach, log, started: Date.now() };
      await save();
      try {
        await perform(root, base, catalog, patch, !!options.compatEach, text => appendFileSync(log, text), runnerFd);
        record.status = "pass";
      } catch (error) {
        record.status = "fail"; failed = true;
        appendFileSync(log, `${String(error)}\n`);
        console.error(`${patch.name}: ${String(error)}`);
      }
      record.finished = Date.now();
      if (resolveBase(root) !== base || await validationIdentity(root, patch.name, base) !== fingerprint) { record.status = "stale"; failed = true; }
      await save();
      console.log(`JCODE_PROGRESS ${JSON.stringify({ current: index + 1, total: selected.length, message: `${patch.name} ${record.status}` })}`);
    }
    if (!await current()) throw new Error("validation inputs changed during run, stop and rerun");
    if (failed) throw new Error("one or more patch validations failed");
  });
}

export function upstreamPackages(commands: readonly string[]): LearningPackage[] {
  const packages = new Map<string, { bins: Set<string>; features: Set<string>; lib: boolean; tests: boolean }>([
    ["jcode", { bins: new Set(["jcode"]), features: new Set(), lib: true, tests: false }],
  ]);
  for (const command of commands) {
    const [launcher, subcommand, ...words] = validationWords(command);
    if ((launcher !== "cargo" && launcher !== "scripts/cargo_exec.sh") || subcommand !== "test") continue;
    const delimiter = words.indexOf("--");
    const args = delimiter < 0 ? words : words.slice(0, delimiter);
    const values = (flag: string) => args.flatMap((arg, i) => {
      const value = arg === flag ? args[i + 1] : arg.startsWith(`${flag}=`) ? arg.slice(flag.length + 1) : undefined;
      return value && !value.startsWith("-") ? [value] : [];
    });
    const bins = values("--bin");
    const lib = args.includes("--lib");
    const tests = args.includes("--tests") || values("--test").length > 0;
    const allTargets = args.includes("--all-targets");
    const fullPackage = !lib && !tests && !bins.length && !args.includes("--bins");
    const features = [...values("--features"), ...values("-F")].flatMap(value => value.split(/[\s,]+/).filter(Boolean));
    for (const name of [...values("-p"), ...values("--package")]) {
      const pkg = packages.get(name) ?? { bins: new Set<string>(), features: new Set<string>(), lib: false, tests: false };
      for (const bin of bins) pkg.bins.add(bin);
      for (const feature of features) pkg.features.add(feature);
      pkg.lib ||= lib || fullPackage || allTargets;
      pkg.tests ||= tests || fullPackage || allTargets;
      packages.set(name, pkg);
    }
  }
  return [...packages.keys()].sort().map(name => {
    const { bins, features, lib, tests } = packages.get(name)!;
    return { name, bins: [...bins], features: [...features], lib, tests };
  });
}

export async function learnUpstream(root: string, options: { merge?: boolean; repeat?: number } = {}): Promise<void> {
  root = resolve(root);
  const base = resolveBase(root);
  const repeat = options.repeat ?? 1;
  if (!Number.isInteger(repeat) || repeat < 1) throw new Error("repeat must be a positive integer");
  const target = join(root, ".tools", "cargo-target", "upstream-learning");
  await withFileLock(join(target, "catalog.lock"), fd => withIsolatedEnv(async env => {
    env.CARGO_TARGET_DIR = target;
    env.JCODE_CATALOG_ROOT = root;
    const learnPackages = upstreamPackages((await discoverPatches(root)).flatMap(patch => patch.metadata.commands));
    const existing = options.merge ? await loadExclusions(root, base) : null;
    const worktree = await prepareWorktree(root, "patch-learn", base, [], undefined, [fd]);
    assertClean(worktree, base);
    const failed = new Set<string>(existing?.failed_tests ?? []);
    const uncompilable = new Set<string>();
    for (let i = 0; i < repeat; i++) {
      const { failedTests, uncompilablePackages } = await learnNextest(root, worktree, base, learnPackages, env, [fd]);
      for (const name of failedTests) failed.add(name);
      for (const name of uncompilablePackages) uncompilable.add(name);
      assertClean(worktree, base);
    }
    if (resolveBase(root) !== base) throw new Error("upstream pin changed during learning");
    await saveExclusions(root, base, [...failed], [...uncompilable]);
  }));
}
