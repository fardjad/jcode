import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanCatalog } from "../src/clean";
import { shortTempRoot } from "../src/isolation";
import { withFileLock } from "../src/primitives";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeFixture() {
  const dir = mkdtempSync(join(shortTempRoot(), "clean-test-"));
  dirs.push(dir);
  const root = join(dir, "repo");
  const tempRoot = join(dir, "tmp");
  mkdirSync(root, { recursive: true });
  mkdirSync(tempRoot, { recursive: true });

  const put = (base: string, rel: string, content = "x") => {
    const full = join(base, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
    return full;
  };

  put(root, "customizations/workers/evals/config.toml", "keep-config");
  put(root, "customizations/workers/evals/results/worker-eval-old/summary.json", "old-eval");
  put(root, ".tools/worker-eval/multipass/run-abc/build.log", "mp-log");
  put(root, ".tools/worker-eval/builds/hash1/build.log", "build-log");
  put(root, ".tools/worker-eval/provenance/hash1.json", "{}");
  put(root, ".tools/patch-tests/run1.log", "patch-log");
  put(root, ".tools/nextest/exclusions/v1.2.0.json", "keep-exclusions");
  put(root, ".tools/cargo-target/debug/bin", "cargo-cache");
  put(root, ".patched-jcode/target/debug/bin", "patched-target");
  put(root, ".patched-jcode/Cargo.toml", "keep-source");
  put(root, ".tools/worker-eval/worktree/Cargo.toml", "eval-worktree");
  put(root, ".git/patch-worktrees/preserved-v0.99.1/file", "old-worktree");

  const staleTemp = put(tempRoot, "jcode-eval-stale/file", "stale");
  const recentTemp = put(tempRoot, "jcode-eval-recent/file", "recent");
  const oldDate = new Date(Date.now() - 3 * 60 * 60 * 1000);
  utimesSync(join(tempRoot, "jcode-eval-stale"), oldDate, oldDate);
  utimesSync(staleTemp, oldDate, oldDate);

  return { root, tempRoot, staleTemp, recentTemp };
}

describe("cleanCatalog", () => {
  test("dry-run reports targets without deleting anything", async () => {
    const f = makeFixture();
    const report = await cleanCatalog(f.root, { dryRun: true, tempDirs: [f.tempRoot] });
    expect(report.dryRun).toBe(true);
    expect(report.removed.length).toBeGreaterThanOrEqual(7);
    expect(existsSync(join(f.root, "customizations/workers/evals/results/worker-eval-old"))).toBe(true);
    expect(existsSync(join(f.tempRoot, "jcode-eval-stale"))).toBe(true);
  });

  test("default clean removes eval/temp/preserved worktrees and keeps configs and Cargo caches", async () => {
    const f = makeFixture();
    const report = await cleanCatalog(f.root, { tempDirs: [f.tempRoot] });
    expect(report.removed.length).toBeGreaterThanOrEqual(7);

    expect(existsSync(join(f.root, "customizations/workers/evals/results/worker-eval-old"))).toBe(false);
    expect(existsSync(join(f.root, ".tools/worker-eval/multipass/run-abc"))).toBe(false);
    expect(existsSync(join(f.root, ".tools/worker-eval/builds/hash1"))).toBe(false);
    expect(existsSync(join(f.root, ".tools/worker-eval/provenance/hash1.json"))).toBe(false);
    expect(existsSync(join(f.root, ".tools/patch-tests/run1.log"))).toBe(false);
    expect(existsSync(join(f.root, ".git/patch-worktrees/preserved-v0.99.1"))).toBe(false);
    expect(existsSync(join(f.tempRoot, "jcode-eval-stale"))).toBe(false);

    // Preserved
    expect(existsSync(join(f.root, "customizations/workers/evals/config.toml"))).toBe(true);
    expect(existsSync(join(f.root, ".tools/nextest/exclusions/v1.2.0.json"))).toBe(true);
    expect(existsSync(join(f.root, ".tools/cargo-target/debug/bin"))).toBe(true);
    expect(existsSync(join(f.root, ".patched-jcode/target/debug/bin"))).toBe(true);
    expect(existsSync(join(f.tempRoot, "jcode-eval-recent"))).toBe(true);
  });

  test("--all removes Cargo caches and eval worktree while preserving .patched-jcode source", async () => {
    const f = makeFixture();
    await cleanCatalog(f.root, { all: true, tempDirs: [f.tempRoot] });

    expect(existsSync(join(f.root, ".tools/cargo-target"))).toBe(false);
    expect(existsSync(join(f.root, ".patched-jcode/target"))).toBe(false);
    expect(existsSync(join(f.root, ".tools/worker-eval/worktree"))).toBe(false);
    expect(existsSync(join(f.root, ".patched-jcode/Cargo.toml"))).toBe(true);
  });

  test("--all refuses while build.lock is actively held", async () => {
    const f = makeFixture();
    const lockPath = join(f.root, ".tools/worker-eval/build.lock");
    await withFileLock(lockPath, async () => {
      await expect(cleanCatalog(f.root, { all: true, tempDirs: [f.tempRoot] })).rejects.toThrow(
        /active lock is held/,
      );
    });
    expect(existsSync(join(f.root, ".tools/cargo-target/debug/bin"))).toBe(true);
  });
});
