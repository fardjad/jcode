import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runValidations, testAll as runAll, validationIdentity } from "../src/validate";
import { NEXTEST_VERSION, nextestTarget, saveExclusions } from "../src/nextest";
import type { Patch } from "../src/patches";

const roots: string[] = [];
const temp = () => { const path = mkdtempSync(join(tmpdir(), "validation-fixture-")); roots.push(path); return path; };
const environment = () => Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixturePatch(command: string): Patch {
  return { name: "0001-fixture.patch", path: "/unused", metadata: { intent: "test", dependencies: [], filename: "0001-fixture.patch", commands: [command] } };
}

describe("validation accounting", () => {
  test("runs pinned nextest with live output and rejects zero tests", async () => {
    const root = temp(), tree = join(root, "tree"), argumentsFile = join(root, "args"), target = join(root, "target");
    mkdirSync(tree);
    const binary = join(root, ".tools", "nextest", NEXTEST_VERSION, nextestTarget(), "cargo-nextest");
    mkdirSync(join(binary, ".."), { recursive: true });
    writeFileSync(binary, `#!/bin/sh
if [ "$1" = --version ]; then echo 'cargo-nextest ${NEXTEST_VERSION}'; exit; fi
printf '%s\\n' "$JCODE_DEV_FEATURE_PROFILE" "$CARGO_TARGET_DIR" "$@" > "$ARGUMENTS_FILE"
case "$FIXTURE" in
 zero) echo 'no tests to run'; exit 4;;
 fail) echo 'test module::bad ... FAILED'; exit 1;;
esac
`, { mode: 0o755 });
    const env = { ...environment(), ARGUMENTS_FILE: argumentsFile, CARGO_TARGET_DIR: target, FIXTURE: "zero" };
    await saveExclusions(root, "base", ["module::other", "module::selected"]);
    const patch = fixturePatch("cargo test --lib module::selected -- --exact");
    let streamed = "";
    await expect(runValidations(root, tree, "base", [patch], env, text => { streamed += text; })).rejects.toThrow("no tests executed; nextest exit 4");
    expect(streamed).toContain("no tests to run");
    env.FIXTURE = "pass";
    await runValidations(root, tree, "base", [patch], env);
    expect(readFileSync(argumentsFile, "utf8").trimEnd().split("\n")).toEqual([
      "minimal", target, "nextest", "run", "--manifest-path", join(tree, "Cargo.toml"),
      "--config-file", join(root, "nextest.toml"), "--profile", "compat", "--lib",
      "--filterset", "test(=module::selected) and not test(=module::other)", "--no-tests=fail",
    ]);
    env.FIXTURE = "fail";
    await expect(runValidations(root, tree, "base", [patch], env)).rejects.toThrow("validation failed in 0001-fixture.patch");
  });

  test("isolates JCODE_HOME across sequential validation commands", async () => {
    const root = temp();
    writeFileSync(join(root, "first.sh"), 'mkdir -p "$JCODE_HOME" && printf polluted > "$JCODE_HOME/state.json"\n');
    writeFileSync(join(root, "second.sh"), 'test ! -e "$JCODE_HOME/state.json"\n');
    await runValidations(root, root, "base", [fixturePatch("bash first.sh"), fixturePatch("bash second.sh")], environment());
  });

  test("runs non-Rust validations through bash without provisioning nextest", async () => {
    const root = temp();
    writeFileSync(join(root, "fixture.sh"), 'printf "%s\\n" "$1" > result\n');
    await runValidations(root, root, "base", [fixturePatch('bash fixture.sh "$((20 + 22))"')], environment());
    expect(readFileSync(join(root, "result"), "utf8")).toBe("42\n");
  });
});

describe("closure cache", () => {
  test("dependency, nextest config and exclusions invalidate dependent closure", async () => {
    const root = temp(), patches = join(root, "patches"), bin = join(root, "bin");
    mkdirSync(patches); mkdirSync(bin);
    const original = process.env.PATH;
    const rustc = join(bin, "rustc");
    writeFileSync(rustc, "#!/bin/sh\necho 'rustc fixture 1'\n"); chmodSync(rustc, 0o755);
    process.env.PATH = `${bin}:${original ?? ""}`;
    const patchText = (name: string, dependency: string, detail: string) => `X-Jcode-Patch-Intent: test\nX-Jcode-Patch-Depends-On: ${dependency}\nX-Jcode-Patch-File: ${name}\n\nPatch intent:\n${detail}\nWhy it exists:\nfixture\nUpstream integration points:\nfixture\nUpdate guidance:\nfixture\nValidation:\ncargo test --lib\n---\n`;
    const first = join(patches, "0001-first.patch"), second = join(patches, "0002-second.patch");
    writeFileSync(first, patchText("0001-first.patch", "none", "first"));
    writeFileSync(second, patchText("0002-second.patch", "0001-first.patch", "second"));
    try {
      const initial = await validationIdentity(root, "0002-second.patch", "base");
      writeFileSync(first, patchText("0001-first.patch", "none", "changed"));
      const changed = await validationIdentity(root, "0002-second.patch", "base");
      expect(changed).not.toBe(initial);
      writeFileSync(join(root, "nextest.toml"), "[profile.compat]\nfail-fast = false\n");
      const config = await validationIdentity(root, "0002-second.patch", "base");
      expect(config).not.toBe(changed);
      await saveExclusions(root, "base", ["upstream::broken"]);
      expect(await validationIdentity(root, "0002-second.patch", "base")).not.toBe(config);
    } finally { if (original === undefined) delete process.env.PATH; else process.env.PATH = original; }
  });

  test("full stack gate and closure passes are reused, with compatibility upgrades rerun", async () => {
    if (process.platform === "win32") return;
    const root = temp(), bin = join(root, "fake-bin"), calls = join(root, "calls"), index = join(root, "fixture-index");
    mkdirSync(bin);
    const env = { ...environment(), GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" };
    const git = (args: string[], extra: Record<string, string> = {}) => {
      const result = Bun.spawnSync(["git", ...args], { cwd: root, env: { ...env, ...extra }, stdout: "pipe", stderr: "pipe" });
      if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
      return result.stdout.toString();
    };
    git(["init", "-b", "personalized"]);
    writeFileSync(join(root, "fixture.txt"), "old\n");
    writeFileSync(join(root, "VERSION.txt"), "v1.0.0\n");
    git(["add", "fixture.txt", "VERSION.txt"]); git(["commit", "-m", "base"]);
    const base = git(["rev-parse", "HEAD"]).trim();
    git(["update-ref", "refs/jcode/upstream-tags/v1.0.0", base]);
    writeFileSync(join(root, "new-content"), "new\n");
    const blob = git(["hash-object", "-w", "new-content"]).trim();
    const indexEnv = { GIT_INDEX_FILE: index };
    git(["read-tree", "HEAD"], indexEnv);
    git(["update-index", "--add", "--cacheinfo", `100644,${blob},fixture.txt`], indexEnv);
    const tree = git(["write-tree"], indexEnv).trim();
    const message = join(root, "message");
    writeFileSync(message, "fixture patch\n\nX-Jcode-Patch-Intent: fixture\nX-Jcode-Patch-Depends-On: none\nX-Jcode-Patch-File: 0001-fixture.patch\n\nPatch intent:\nfixture\nWhy it exists:\nfixture\nUpstream integration points:\nfixture\nUpdate guidance:\nfixture\nValidation:\ncargo test --lib\n");
    const commit = git(["commit-tree", tree, "-p", base, "-F", message]).trim();
    const patch = git(["-c", "diff.suppressBlankEmpty=true", "format-patch", "--no-signature", "--stdout", "-1", commit]).replace(/^From [0-9a-f]{40} /, `From ${"0".repeat(40)} `);
    mkdirSync(join(root, "patches"));
    writeFileSync(join(root, "patches", "0001-fixture.patch"), patch);
    git(["add", "patches/0001-fixture.patch"]);
    const cargo = join(bin, "cargo"), rustc = join(bin, "rustc");
    writeFileSync(cargo, "#!/bin/sh\necho cargo:$* >> \"$CALLS\"\nif [ \"$FAIL_GATE\" = 1 ]; then exit 1; fi\n");
    writeFileSync(rustc, "#!/bin/sh\necho 'rustc fixture'\n");
    chmodSync(cargo, 0o755); chmodSync(rustc, 0o755);
    const binary = join(root, ".tools", "nextest", NEXTEST_VERSION, nextestTarget(), "cargo-nextest");
    mkdirSync(join(binary, ".."), { recursive: true });
    writeFileSync(binary, `#!/bin/sh
if [ "$1" = --version ]; then echo 'cargo-nextest ${NEXTEST_VERSION}'; exit; fi
for arg; do
  if [ "$arg" = --no-tests=fail ]; then echo validation >> "$CALLS"; exit; fi
done
echo compat >> "$CALLS"
`);
    chmodSync(binary, 0o755);
    const oldPath = process.env.PATH, oldCalls = process.env.CALLS, oldFail = process.env.FAIL_GATE;
    process.env.PATH = `${bin}:${oldPath ?? ""}`; process.env.CALLS = calls; process.env.FAIL_GATE = "0";
    try {
      await runAll(root, {});
      const first = readFileSync(calls, "utf8").trim().split("\n");
      expect(first).toEqual(["cargo:check --workspace --tests", "validation", "compat", "cargo:check --workspace --tests", "validation"]);
      await runAll(root, {});
      expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual(first);
      await runAll(root, { compatEach: true });
      expect(readFileSync(calls, "utf8").trim().split("\n").slice(first.length)).toEqual(["cargo:check --workspace --tests", "validation", "compat"]);
      const results = JSON.parse(readFileSync(join(root, ".tools", "patch-tests", base, "results.json"), "utf8"));
      expect(results.__full_stack__.status).toBe("pass");
      expect(results["0001-fixture.patch"].compat_each).toBe(true);
      process.env.FAIL_GATE = "1";
      await expect(runAll(root, { force: true })).rejects.toThrow("cargo check failed");
      const failed = JSON.parse(readFileSync(join(root, ".tools", "patch-tests", base, "results.json"), "utf8"));
      expect(failed.__full_stack__.status).toBe("fail");
    } finally {
      if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
      if (oldCalls === undefined) delete process.env.CALLS; else process.env.CALLS = oldCalls;
      if (oldFail === undefined) delete process.env.FAIL_GATE; else process.env.FAIL_GATE = oldFail;
    }
  });
});
