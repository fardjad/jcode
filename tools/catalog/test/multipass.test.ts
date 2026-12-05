import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { archiveForTransfer, multipass } from "../src/multipass";
import { shortTempRoot, withIsolatedEnv } from "../src/isolation";
import { prepareWorkerEvalBuild } from "../src/eval";

const dirs: string[] = [];
afterEach(() => { for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true }); });

async function fixture(actualCli = false) {
  const dir = mkdtempSync(join(shortTempRoot(), "multipass-test-")); dirs.push(dir);
  const root = join(dir, "repo"), logs = join(dir, "calls.jsonl"), fake = join(dir, "multipass"), stage = join(dir, "stage.tar");
  mkdirSync(root);
  const file = (path: string, content: string, mode = 0o644) => { const full = join(root, path); mkdirSync(join(full, ".."), { recursive: true }); writeFileSync(full, content, { mode }); };
  await withIsolatedEnv(async env => {
    const git = (...args: string[]) => { const child = Bun.spawnSync(["git", ...args], { cwd: root, env, stdout: "pipe", stderr: "pipe" }); if (child.exitCode) throw new Error(child.stderr.toString()); };
    git("init", "-q");
    file("VERSION.txt", "v1.2.0\n"); file("tools/catalog/src/cli.ts", "original");
    file("patches/one.patch", "edited patch"); file("customizations/workers/blueprints/worker.md", "worker");
    file("customizations/workers/evals/scenarios/demo/fixtures/data.txt", "fixture");
    file("customizations/workers/evals/scenarios/demo/fixtures/.gitignore", "tracked hidden fixture");
    file("tools/package.json", "{}"); file("tools/bun.lock", "lock");
    file("tools/tsconfig.json", readFileSync(join(import.meta.dir, "../../tsconfig.json"), "utf8"));
    file("tools/evaluator/src/resolution-probe.ts", 'import { marker } from "@1jehuang/jcode-sdk"; console.log(marker);\n');
    if (actualCli) for (const name of ["clean", "cli", "eval", "isolation", "metadata", "nextest", "patches", "primitives", "sdk", "validate", "worktree"]) {
      file(`tools/catalog/src/${name}.ts`, readFileSync(join(import.meta.dir, `../src/${name}.ts`), "utf8"));
    }
    git("add", ".");
    if (!actualCli) file("tools/catalog/src/cli.ts", "uncommitted edit");
    file("tools/catalog/src/multipass.ts", readFileSync(join(import.meta.dir, "../src/multipass.ts"), "utf8"));
    file("tools/catalog/src/new.ts", "new source");
    file("customizations/workers/evals/config.toml", "dummy-secret", 0o600);
    file("customizations/workers/evals/results/old/summary.json", "prior result");
    file("tools/catalog/src/.env", "personal-secret");
    file("customizations/workers/evals/scenarios/demo/fixtures/private.pem", "private-key-secret");
    file("customizations/workers/evals/scenarios/demo/fixtures/.credentials", "hidden-secret");
    file("customizations/plugins/example/api_token.txt", "nonobvious-untracked-secret");
    file(".tools/cargo-target/host-cache", "cache-secret");
  });
  const archive = archiveForTransfer([
    { path: "results/worker-eval-fake/summary.json", data: Buffer.from("new result"), mode: 0o600 },
    { path: "diagnostics/build.log", data: Buffer.from("build diagnostics"), mode: 0o600 },
  ]);
  writeFileSync(join(dir, "returned.tar"), archive);
  writeFileSync(join(dir, "returned-build.tar"), archiveForTransfer([
    { path: "diagnostics/build.log", data: Buffer.from("build diagnostics"), mode: 0o600 },
  ]));
  writeFileSync(fake, `#!${process.execPath}\n` + `
import {appendFileSync, copyFileSync, existsSync, readFileSync, statSync, writeFileSync} from 'node:fs';
const a=process.argv.slice(2), dir=${JSON.stringify(dir)};
appendFileSync(${JSON.stringify(logs)}, JSON.stringify(a)+'\\n');
if(existsSync(process.env.HOME+'/Library/Application Support/multipass-client-certificate/multipass_cert_key.pem')) writeFileSync(dir+'/observed-client-key',readFileSync(process.env.HOME+'/Library/Application Support/multipass-client-certificate/multipass_cert_key.pem'));
if(a[0]==='transfer') {
  if(a[1].includes(':')) copyFileSync(dir+(readFileSync(dir+'/action','utf8')==='build' ? '/returned-build.tar' : '/returned.tar'),a[2]);
  else if(a[2].endsWith('/stage.tar')) copyFileSync(a[1],dir+'/stage.tar');
  else { writeFileSync(dir+'/credential',readFileSync(a[1])); writeFileSync(dir+'/credential-mode',String(statSync(a[1]).mode & 0o777)); }
}
if(a[0]==='exec' && a[7].includes('bun tools/scripts/isolate_config.ts')) {
  writeFileSync(dir+'/action',a.at(-1)==='build' ? 'build' : 'evaluate');
  if(existsSync(dir+'/fail-run')) { console.error('dummy-secret\\n'+readFileSync(dir+'/fail-run','utf8')); process.exit(9); }
  if(a.at(-1)==='build') {
    const p = {schema:1,input_schema:1,status:'success',action:'reused',built:false,reused:true,fingerprint:'a'.repeat(64),binaries:{jcode:{sha256:'b'.repeat(64)},'jcode-harness-api-bridge':{sha256:'c'.repeat(64)}},secret:'dummy-secret'};
    console.log(existsSync(dir+'/provenance') ? readFileSync(dir+'/provenance','utf8') : JSON.stringify(p));
  } else console.log('dummy-secret live output');
}
if(a[0]==='exec' && a[7].includes('rm -f --') && existsSync(dir+'/fail-cleanup')) process.exit(8);
`);
  chmodSync(fake, 0o755);
  const calls = () => existsSync(logs) ? readFileSync(logs, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]) : [];
  const run = (action: "setup" | "build" | "evaluate", scenario?: string) => multipass({ root, guest: "test-guest", action, scenario, executable: fake, platform: "darwin" });
  return { dir, root, file, run, calls, stage };
}

function records(path: string): Record<string, string> {
  const data = readFileSync(path), out: Record<string, string> = {};
  for (let offset = 0; offset + 512 <= data.length;) {
    const h = data.subarray(offset, offset + 512); offset += 512;
    if (h.every(n => n === 0)) break;
    const field = (start: number, size: number) => h.subarray(start, start + size).toString().replace(/\0.*$/s, "");
    const prefix = field(345, 155), name = (prefix ? prefix + "/" : "") + field(0, 100), size = parseInt(field(124, 12), 8);
    expect(h[156]).toBe(48); expect(field(257, 6)).toBe("ustar");
    out[name] = data.subarray(offset, offset + size).toString(); offset += Math.ceil(size / 512) * 512;
  }
  return out;
}

describe("Multipass boundary", () => {
  test("setup names Ubuntu 26.04 and checks unprivileged stock Bubblewrap", async () => {
    const f = await fixture(); await f.run("setup");
    expect(f.calls()[0]).toEqual(["launch", "26.04", "--name", "test-guest", "--cpus", "4", "--memory", "8G", "--disk", "40G"]);
    const script = f.calls()[1]![7]!;
    expect(script).toContain('test "$(id -u)" != 0'); expect(script).toContain("bwrap --unshare-user");
    expect(script).toContain('curl -fsSL https://bun.sh/install | bash');
    expect(script).toContain('"$HOME/.bun/bin/bun" --version');
    expect(script).not.toMatch(/apparmor|sysctl/i);
  });

  test("dependency install gives lifecycle scripts an explicit guest PATH and keeps frozen lockfile", async () => {
    const f = await fixture(); await f.run("build");
    const install = f.calls().find(a => a[0] === "exec" && a[7]?.includes("install --frozen-lockfile"))![7]!;
    expect(install).toContain('export PATH="$HOME/.bun/bin:$HOME/.cargo/bin:/usr/local/bin:/usr/bin:/bin"');
    expect(install).toContain('"$HOME/.bun/bin/bun" install --frozen-lockfile');
    expect(install).not.toContain("$PATH");
  });

  test("build and evaluate remove the guest run directory in finally without touching build-cache", async () => {
    const f = await fixture();
    await f.run("build");
    const cleanup = f.calls().find(a => a[0] === "exec" && a[7] === 'rm -rf -- "$1"');
    expect(cleanup).toBeDefined();
    expect(cleanup![9]).toMatch(/\/\.local\/share\/jcode-multipass\/run-[0-9a-f-]+$/);
    expect(cleanup![9]).not.toContain("build-cache");
  });

  test("staged evaluator resolves the synced SDK through the workspace tsconfig", async () => {
    const f = await fixture();
    await f.run("evaluate", "demo");
    const staged = records(f.stage);
    expect(staged["tools/tsconfig.json"]).toBe(readFileSync(join(import.meta.dir, "../../tsconfig.json"), "utf8"));
    expect(staged["tools/evaluator/src/resolution-probe.ts"]).toBeDefined();
    await withIsolatedEnv(async env => {
      for (const includeConfig of [false, true]) {
        const root = join(f.dir, includeConfig ? "with-config" : "without-config");
        const put = (path: string, data: string) => { const full = join(root, path); mkdirSync(join(full, ".."), { recursive: true }); writeFileSync(full, data); };
        put("tools/evaluator/src/resolution-probe.ts", staged["tools/evaluator/src/resolution-probe.ts"]!);
        if (includeConfig) put("tools/tsconfig.json", staged["tools/tsconfig.json"]!);
        // sdk-sync publishes this path; no package is installed in node_modules.
        put(".tools/sdk/typescript/src/index.ts", 'export const marker = "SDK_RESOLVED";\n');
        const child = Bun.spawnSync([process.execPath, "tools/evaluator/src/resolution-probe.ts"], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
        if (includeConfig) {
          expect(child.exitCode).toBe(0);
          expect(child.stdout.toString().trim()).toBe("SDK_RESOLVED");
        } else {
          expect(child.exitCode).not.toBe(0);
          expect(child.stderr.toString()).toContain("@1jehuang/jcode-sdk");
        }
      }
    });
  });

  test("live SDK preparation follows dependency and pinned Git setup before evaluation", async () => {
    const f = await fixture();
    const log = spyOn(console, "log").mockImplementation(() => {});
    try { await f.run("build"); await f.run("evaluate", "demo"); } finally { log.mockRestore(); }
    const calls = f.calls();
    const installs = calls.map((a, i) => a[0] === "exec" && a[7]?.includes("install --frozen-lockfile") ? i : -1).filter(i => i >= 0);
    const runs = calls.map((a, i) => a[0] === "exec" && a[7]?.includes("exec flock -n") ? i : -1).filter(i => i >= 0);
    expect(installs).toHaveLength(2); expect(runs).toHaveLength(2);
    expect(installs[0]!).toBeLessThan(runs[0]!); expect(installs[1]!).toBeLessThan(runs[1]!);
    const build = calls[runs[0]!]!, live = calls[runs[1]!]!;
    expect(build.at(-1)).toBe("build"); expect(live.slice(-2)).toEqual(["evaluate", "demo"]);
    const script = live[7]!;
    expect(script).toBe(build[7]!);
    const init = script.indexOf('git -C "$cache/repo" init -q');
    const fetch = script.indexOf('git fetch --no-tags https://github.com/1jehuang/jcode.git "+refs/tags/$version:refs/jcode/upstream-tags/$version"');
    const sync = script.indexOf('if [ "$1" = evaluate ]; then bun tools/scripts/isolate_config.ts -- bun tools/catalog/src/cli.ts sdk-sync; fi');
    const evaluate = script.indexOf('exec bun tools/scripts/isolate_config.ts -- bun tools/catalog/src/cli.ts workers "$@"');
    expect(init).toBeGreaterThan(-1); expect(fetch).toBeGreaterThan(init);
    expect(sync).toBeGreaterThan(fetch); expect(evaluate).toBeGreaterThan(sync);
    expect(live[12]).toBe("v1.2.0");
  });

  test("build exposes only validated reuse provenance and suppresses live output", async () => {
    const f = await fixture();
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await f.run("build");
      expect(log.mock.calls).toEqual([[JSON.stringify({ action: "reused", fingerprint: "a".repeat(64), binaries: { jcode: "b".repeat(64), "jcode-harness-api-bridge": "c".repeat(64) } })]]);
      expect(existsSync(join(f.root, "customizations/workers/evals/results/worker-eval-fake"))).toBe(false);
      log.mockClear();
      writeFileSync(join(f.dir, "provenance"), JSON.stringify({ schema: 1, input_schema: 1, status: "success", action: "built", built: true, reused: false, fingerprint: "a".repeat(64), binaries: { jcode: { sha256: "b".repeat(64), path: "dummy-secret" }, "jcode-harness-api-bridge": { sha256: "c".repeat(64) } } }));
      await f.run("build");
      expect(log.mock.calls).toEqual([[JSON.stringify({ action: "built", fingerprint: "a".repeat(64), binaries: { jcode: "b".repeat(64), "jcode-harness-api-bridge": "c".repeat(64) } })]]);
      log.mockClear();
      await f.run("evaluate");
      expect(log.mock.calls).toEqual([]);
      writeFileSync(join(f.dir, "provenance"), JSON.stringify({ action: "reused", fingerprint: "dummy-secret" }));
      await expect(f.run("build")).rejects.toThrow("invalid build provenance from Multipass guest");
      expect(log.mock.calls).toEqual([]);
    } finally { log.mockRestore(); }
  });

  test("refuses to overwrite a result with the same ID", async () => {
    const f = await fixture();
    const result = join(f.root, "customizations/workers/evals/results/worker-eval-fake/summary.json");
    f.file("customizations/workers/evals/results/worker-eval-fake/summary.json", "existing result");
    await expect(f.run("evaluate")).rejects.toThrow("EEXIST");
    expect(readFileSync(result, "utf8")).toBe("existing result");
  });

  test("copies only the Multipass client identity to disposable HOME", async () => {
    const f = await fixture();
    const home = join(f.dir, "client-home"), cert = join(home, "Library/Application Support/multipass-client-certificate");
    mkdirSync(cert, { recursive: true }); writeFileSync(join(cert, "multipass_cert.pem"), "dummy certificate"); writeFileSync(join(cert, "multipass_cert_key.pem"), "dummy client key");
    await multipass({ root: f.root, guest: "test-guest", action: "setup", executable: join(f.dir, "multipass"), platform: "darwin", clientHome: home });
    expect(readFileSync(join(f.dir, "observed-client-key"), "utf8")).toBe("dummy client key");
  });

  test("build stages current eligible files without config, git, results or host cache", async () => {
    const f = await fixture();
    rmSync(join(f.root, "customizations/workers/evals/config.toml"));
    symlinkSync("/definitely-not-a-config", join(f.root, "customizations/workers/evals/config.toml"));
    await f.run("build");
    const staged = records(f.stage);
    expect(staged["tools/catalog/src/cli.ts"]).toBe("uncommitted edit");
    expect(staged["tools/catalog/src/new.ts"]).toBeUndefined();
    expect(staged["customizations/workers/evals/scenarios/demo/fixtures/.gitignore"]).toBe("tracked hidden fixture");
    expect(JSON.stringify(staged)).not.toContain("nonobvious-untracked-secret");
    expect(staged["patches/one.patch"]).toBe("edited patch");
    expect(JSON.stringify(staged)).not.toMatch(/dummy-secret|personal-secret|private-key-secret|hidden-secret|prior result|cache-secret|\.git\//);
    expect(f.calls().filter(a => a[0] === "transfer").length).toBe(2);
    expect(f.calls().some(a => a.join(" ").includes("refs/tags/$version:refs/jcode/upstream-tags/$version"))).toBe(true);
    expect(readFileSync(join(f.root, ".tools/worker-eval/multipass", readdirSync(join(f.root, ".tools/worker-eval/multipass"))[0]!, "build.log"), "utf8")).toBe("build diagnostics");
  });

  test("staged CLI loads with the untracked adapter but no unrelated untracked files", async () => {
    const f = await fixture(true); await f.run("build");
    const staged = records(f.stage), destination = join(f.dir, "staged");
    expect(staged["tools/catalog/src/multipass.ts"]).toContain("export async function multipass");
    expect(staged["tools/catalog/src/new.ts"]).toBeUndefined();
    expect(staged["customizations/plugins/example/api_token.txt"]).toBeUndefined();
    for (const [path, contents] of Object.entries(staged)) {
      mkdirSync(join(destination, path, ".."), { recursive: true }); writeFileSync(join(destination, path), contents);
    }
    const result = Bun.spawnSync([process.execPath, join(destination, "tools/catalog/src/cli.ts"), "--help"], { cwd: destination, stdout: "pipe", stderr: "pipe" });
    expect(result.stderr.toString()).toBe(""); expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("workers multipass");
  });

  test("live failure reports a safe phase without guest output", async () => {
    const f = await fixture();
    writeFileSync(join(f.dir, "fail-run"), "ERROR: settings preflight failed with exit status 17; no build was started\ncredential=another-secret");
    let message = ""; try { await f.run("evaluate", "demo"); } catch (e) { message = String(e); }
    expect(message).toContain("settings preflight"); expect(message).toContain("17");
    expect(message).toContain("test-guest"); expect(message).toContain("demo");
    expect(message).not.toContain("dummy-secret"); expect(message).not.toContain("another-secret");
  });

  test("live failure cleans only its credential and returns new evidence", async () => {
    const f = await fixture(); writeFileSync(join(f.dir, "fail-run"), "");
    await expect(f.run("evaluate", "demo")).rejects.toThrow("failed (9)");
    expect(readFileSync(join(f.dir, "credential"), "utf8")).toBe("dummy-secret");
    const create = f.calls().find(a => a[0] === "exec" && a[7]?.includes("set -o noclobber"))!;
    expect(create[7]).toContain('chmod 600 "$2"');
    expect(readFileSync(join(f.dir, "credential-mode"), "utf8")).toBe(String(0o600));
    expect(JSON.stringify(records(f.stage))).not.toContain("dummy-secret");
    const cleanup = f.calls().find(a => a[0] === "exec" && a[7]?.includes("rm -f --"))!;
    expect(cleanup.at(-1)).toMatch(/^\/home\/ubuntu\/\.local\/share\/jcode-multipass\/run-[a-f0-9-]+\/catalog\/customizations\/workers\/evals\/config\.toml$/);
    expect(readFileSync(join(f.root, "customizations/workers/evals/results/worker-eval-fake/summary.json"), "utf8")).toBe("new result");
    expect(readFileSync(join(f.root, "customizations/workers/evals/results/old/summary.json"), "utf8")).toBe("prior result");
  });

  test("cleanup failure identifies the guest and exact credential path without its content", async () => {
    const f = await fixture(); writeFileSync(join(f.dir, "fail-cleanup"), "");
    let message = ""; try { await f.run("evaluate"); } catch (e) { message = String(e); }
    expect(message).toContain("credential cleanup failed: guest=test-guest path=/home/ubuntu/");
    expect(message).toContain("/customizations/workers/evals/config.toml"); expect(message).not.toContain("dummy-secret");
  });

  test("rejects unsafe guest output before copying results", async () => {
    const f = await fixture();
    const archive = archiveForTransfer([{ path: "results/x/outside", data: Buffer.from("bad"), mode: 0o600 }]);
    archive.write("results/../outside\0", 0, "utf8");
    archive.fill(0x20, 148, 156);
    archive.write(archive.subarray(0, 512).reduce((sum, n) => sum + n, 0).toString(8).padStart(7, "0") + "\0", 148, "ascii");
    writeFileSync(join(f.dir, "returned-build.tar"), archive);
    await expect(f.run("build")).rejects.toThrow("unsafe archive path");
    expect(existsSync(join(f.root, "outside"))).toBe(false);
  });

  test("unsafe inputs and symlinked eligible source fail before transfer", async () => {
    const f = await fixture();
    await expect(multipass({ root: f.root, guest: "bad;guest", action: "build", executable: "/bin/false", platform: "darwin" })).rejects.toThrow("invalid guest");
    rmSync(join(f.root, "tools/catalog/src/cli.ts")); symlinkSync("/etc/passwd", join(f.root, "tools/catalog/src/cli.ts"));
    await expect(f.run("build")).rejects.toThrow();
    expect(f.calls()).toEqual([]);
  });

  test("rejects missing and ambiguous tracked inputs before transfer", async () => {
    for (const kind of ["missing", "key"]) {
      const f = await fixture();
      if (kind === "missing") rmSync(join(f.root, "customizations/workers/evals/scenarios/demo/fixtures/data.txt"));
      else {
        const result = Bun.spawnSync(["git", "add", "-f", "customizations/workers/evals/scenarios/demo/fixtures/private.pem"], { cwd: f.root });
        expect(result.exitCode).toBe(0);
      }
      await expect(f.run("build")).rejects.toThrow(kind === "key" ? "ambiguous tracked input" : "ENOENT");
      expect(f.calls()).toEqual([]);
    }
  });

  test("repeated runs use one private build layout and separate run inputs", async () => {
    const f = await fixture();
    await f.run("build"); await f.run("build");
    const layouts = f.calls().filter(a => a[0] === "exec" && a[7]?.includes('ln -s "$2/evaluation"'));
    expect(layouts).toHaveLength(2);
    expect(layouts[0]![9]).not.toBe(layouts[1]![9]);
    expect(layouts[0]![10]).toBe(layouts[1]![10]);
    expect(layouts[0]![10]).toEndWith("/build-cache");
    expect(layouts[0]![7]).toContain('ln -s "$2/repo/.git" .git');
    expect(layouts[0]![7]).toContain('ln -s "$2/cargo-target" .tools/cargo-target');
    const runs = f.calls().filter(a => a[0] === "exec" && a[7]?.includes('exec flock -n'));
    expect(runs).toHaveLength(2);
    expect(runs[0]![10]).toBe(runs[1]![10]);
    expect(runs[0]![7]).toContain('git -C "$cache/repo" init -q');
    expect(runs[0]![7]).toContain("refs/tags/$version:refs/jcode/upstream-tags/$version");
    expect(f.calls().find(a => a[0] === "exec" && a[7]?.includes("worker-eval-provenance"))![7]).toContain('catalog/.tools/worker-eval-provenance');
  });
});

test("shared cache verifies repeated builds across per-run catalogs", async () => {
  const dir = mkdtempSync(join(shortTempRoot(), "multipass-reuse-")); dirs.push(dir);
  const repo = join(dir, "cache", "repo"), evaluation = join(dir, "cache", "evaluation"), target = join(dir, "cache", "cargo-target");
  for (const path of [repo, evaluation, target]) mkdirSync(path, { recursive: true });
  const git = (root: string, ...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  git(repo, "init", "-q");
  mkdirSync(join(repo, "scripts"));
  writeFileSync(join(repo, "scripts/cargo_exec.sh"), `#!/bin/bash
set -eu
echo build >> ${JSON.stringify(join(dir, "build-count"))}
mkdir -p "$CARGO_TARGET_DIR/debug"
echo jcode > "$CARGO_TARGET_DIR/debug/jcode"
echo bridge > "$CARGO_TARGET_DIR/debug/jcode-harness-api-bridge"
`);
  writeFileSync(join(repo, "source.txt"), "upstream\n");
  git(repo, "add", "."); git(repo, "commit", "--no-gpg-sign", "-qm", "upstream");
  git(repo, "update-ref", "refs/jcode/upstream-tags/v1.0.0", git(repo, "rev-parse", "HEAD"));
  writeFileSync(join(repo, "source.txt"), "patched\n"); git(repo, "add", "source.txt");
  git(repo, "commit", "--no-gpg-sign", "-qm", `fixture

X-Jcode-Patch-Intent: fixture
X-Jcode-Patch-Depends-On: none
X-Jcode-Patch-File: 0001-fixture.patch

Patch intent:
fixture

Why it exists:
fixture

Upstream integration points:
fixture

Update guidance:
fixture

Validation:
cargo test fixture`);
  const patch = git(repo, "format-patch", "--no-signature", "--stdout", "-1") + "\n";
  const catalog = (name: string) => {
    const root = join(dir, name); mkdirSync(join(root, ".tools"), { recursive: true }); mkdirSync(join(root, "patches"));
    writeFileSync(join(root, "VERSION.txt"), "v1.0.0\n"); writeFileSync(join(root, "patches/0001-fixture.patch"), patch);
    symlinkSync(join(repo, ".git"), join(root, ".git"));
    symlinkSync(evaluation, join(root, ".tools/worker-eval")); symlinkSync(target, join(root, ".tools/cargo-target"));
    return root;
  };
  const firstRoot = catalog("run-one"), secondRoot = catalog("run-two");
  const fakeBin = join(dir, "bin"), rustc = join(fakeBin, "rustc"); mkdirSync(fakeBin);
  writeFileSync(rustc, "#!/bin/sh\nprintf 'rustc 1.0\nhost: fixture\n'\n"); chmodSync(rustc, 0o755);
  const originalPath = process.env.PATH; process.env.PATH = `${fakeBin}:${originalPath ?? ""}`;
  try {
    const first = await prepareWorkerEvalBuild(firstRoot);
    const second = await prepareWorkerEvalBuild(secondRoot);
    expect(first.action).toBe("built"); expect(second.action).toBe("reused");
    expect(second.source.worktree).toBe(join(evaluation, "worktree"));
    expect(second.binary_paths.jcode).toBe(join(target, "worker-eval/debug/jcode"));
    expect(readFileSync(join(dir, "build-count"), "utf8")).toBe("build\n");
    writeFileSync(join(secondRoot, "patches/0001-fixture.patch"), patch.replace("X-Jcode-Patch-Intent: fixture", "X-Jcode-Patch-Intent: changed"));
    const changed = await prepareWorkerEvalBuild(secondRoot);
    expect(changed.action).toBe("built"); expect(changed.fingerprint).not.toBe(first.fingerprint);
    writeFileSync(rustc, "#!/bin/sh\nprintf 'rustc 2.0\nhost: fixture\n'\n");
    const toolchain = await prepareWorkerEvalBuild(secondRoot);
    expect(toolchain.action).toBe("built"); expect(toolchain.fingerprint).not.toBe(changed.fingerprint);
    writeFileSync(toolchain.binary_paths.jcode, "tampered");
    expect((await prepareWorkerEvalBuild(secondRoot)).action).toBe("built");
    expect(existsSync(join(evaluation, "provenance"))).toBe(false);
    expect(existsSync(join(evaluation, "results"))).toBe(false);
  } finally { process.env.PATH = originalPath; }
});
