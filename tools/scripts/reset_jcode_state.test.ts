import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { shortTempRoot } from "../catalog/src/isolation";
import { resetJcodeState, resolveTaskDir } from "./reset_jcode_state";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeFixture() {
  const root = mkdtempSync(join(shortTempRoot(), "reset-jcode-test-"));
  dirs.push(root);
  const home = join(root, "home");
  const jcodeDir = join(home, ".jcode");
  const repoRoot = join(jcodeDir, "source");
  const xdgConfig = join(home, ".config/jcode");
  const runtimeDir = join(root, "runtime");
  const taskDir = join(root, "tmp/jcode-bg-tasks");
  const externalDir = join(root, "external-target");

  const put = (path: string, content = "x") => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, content);
    return path;
  };

  // Fake repo assets inside ~/.jcode/source/customizations
  put(join(repoRoot, "customizations/config.toml"), "managed-config");
  put(join(repoRoot, "customizations/plugins/rtk/rtk-transform"), "plugin");
  put(join(repoRoot, "customizations/workers/blueprints/coordinator.md"), "coord");
  put(join(repoRoot, "customizations/skills/author-plan/SKILL.md"), "skill");

  // Symlinked managed assets in ~/.jcode
  mkdirSync(jcodeDir, { recursive: true });
  symlinkSync(join(repoRoot, "customizations/config.toml"), join(jcodeDir, "config.toml"));
  symlinkSync(join(repoRoot, "customizations/plugins"), join(jcodeDir, "plugins"));
  symlinkSync(join(repoRoot, "customizations/workers/blueprints"), join(jcodeDir, "worker-blueprints"));
  symlinkSync(join(repoRoot, "customizations/skills"), join(jcodeDir, "skills"));

  // Private config and auth/credential files (must be preserved)
  put(join(jcodeDir, "config.private.toml"), "private-config");
  put(join(jcodeDir, "auth.json"), "{}");
  put(join(jcodeDir, "openai-auth.json"), "{}");
  put(join(jcodeDir, "account-pool.json"), "{}");
  put(join(jcodeDir, "gemini_oauth.json"), "{}");
  put(join(jcodeDir, "mcp_oauth.json"), "{}");
  put(join(xdgConfig, "openrouter.env"), "OPENROUTER_API_KEY=secret");

  // External target for unmanaged symlink (link removed, target untouched)
  put(join(externalDir, "precious.txt"), "do-not-delete");
  symlinkSync(externalDir, join(jcodeDir, "unmanaged-link"));

  // Junk under ~/.jcode (must be removed)
  put(join(jcodeDir, "sessions/dispatch-1.json"), "{}");
  put(join(jcodeDir, "dispatch-operations/abc.json"), "{}");
  put(join(jcodeDir, "extraction-operations/def.json"), "{}");
  put(join(jcodeDir, "logs/jcode.log"), "log");
  put(join(jcodeDir, "cache/index.bin"), "cache");
  put(join(jcodeDir, "memory/global.json"), "{}");
  put(join(jcodeDir, "reload-traces/trace.json"), "{}");
  put(join(jcodeDir, "claude_oauth_usage.json"), "{}");

  // Runtime & background task junk (must be removed)
  put(join(runtimeDir, "jcode-tool-payloads/sess1/out.txt"), "spill");
  put(join(runtimeDir, "jcode.sock"), "");
  put(join(runtimeDir, "jcode-daemon.lock"), "");
  put(join(runtimeDir, "unrelated-app.sock"), "keep-me");
  put(join(taskDir, "task1.output"), "bg-out");

  return { home, jcodeDir, repoRoot, xdgConfig, runtimeDir, taskDir, externalDir };
}

describe("resetJcodeState", () => {
  test("refuses when a jcode process is running unless forced", () => {
    const f = makeFixture();
    expect(() =>
      resetJcodeState({
        home: f.home,
        jcodeDir: f.jcodeDir,
        runtimeDir: f.runtimeDir,
        taskDir: f.taskDir,
        repoRoot: f.repoRoot,
        checkRunning: () => true,
      }),
    ).toThrow(/jcode process is running/);
  });

  test("dry-run previews removals without touching disk", () => {
    const f = makeFixture();
    const report = resetJcodeState({
      home: f.home,
      jcodeDir: f.jcodeDir,
      runtimeDir: f.runtimeDir,
      taskDir: f.taskDir,
      repoRoot: f.repoRoot,
      dryRun: true,
      checkRunning: () => false,
    });
    expect(report.dryRun).toBe(true);
    expect(report.removed.length).toBeGreaterThan(0);
    expect(existsSync(join(f.jcodeDir, "sessions/dispatch-1.json"))).toBe(true);
    expect(existsSync(join(f.runtimeDir, "jcode-tool-payloads"))).toBe(true);
  });

  test("preserves repo symlinks, private config, auth/keys, and repo checkout; wipes all jcode junk without traversing symlinks", () => {
    const f = makeFixture();
    const report = resetJcodeState({
      home: f.home,
      jcodeDir: f.jcodeDir,
      runtimeDir: f.runtimeDir,
      taskDir: f.taskDir,
      repoRoot: f.repoRoot,
      checkRunning: () => false,
    });

    expect(report.dryRun).toBe(false);

    // Preserved
    for (const keep of [
      join(f.jcodeDir, "source/customizations/config.toml"),
      join(f.jcodeDir, "config.toml"),
      join(f.jcodeDir, "plugins"),
      join(f.jcodeDir, "worker-blueprints"),
      join(f.jcodeDir, "skills"),
      join(f.jcodeDir, "config.private.toml"),
      join(f.jcodeDir, "auth.json"),
      join(f.jcodeDir, "openai-auth.json"),
      join(f.jcodeDir, "account-pool.json"),
      join(f.jcodeDir, "gemini_oauth.json"),
      join(f.jcodeDir, "mcp_oauth.json"),
      join(f.xdgConfig, "openrouter.env"),
      join(f.runtimeDir, "unrelated-app.sock"),
      join(f.externalDir, "precious.txt"),
    ]) {
      expect(existsSync(keep)).toBe(true);
    }
    expect(readFileSync(join(f.externalDir, "precious.txt"), "utf8")).toBe("do-not-delete");

    // Removed
    for (const gone of [
      join(f.jcodeDir, "sessions"),
      join(f.jcodeDir, "dispatch-operations"),
      join(f.jcodeDir, "extraction-operations"),
      join(f.jcodeDir, "logs"),
      join(f.jcodeDir, "cache"),
      join(f.jcodeDir, "memory"),
      join(f.jcodeDir, "reload-traces"),
      join(f.jcodeDir, "claude_oauth_usage.json"),
      join(f.jcodeDir, "unmanaged-link"),
      join(f.runtimeDir, "jcode-tool-payloads"),
      join(f.runtimeDir, "jcode.sock"),
      join(f.runtimeDir, "jcode-daemon.lock"),
      f.taskDir,
    ]) {
      expect(existsSync(gone)).toBe(false);
    }
  });

  test("ignores empty JCODE_HOME and TMPDIR instead of resolving to cwd", () => {
    const f = makeFixture();
    const prevJcodeHome = process.env.JCODE_HOME;
    const prevTmpdir = process.env.TMPDIR;
    process.env.JCODE_HOME = "";
    process.env.TMPDIR = "";
    try {
      expect(resolveTaskDir({ TMPDIR: "" })).toBe(join(tmpdir(), "jcode-bg-tasks"));
      expect(resolveTaskDir({ TMPDIR: "   " })).toBe(join(tmpdir(), "jcode-bg-tasks"));

      const report = resetJcodeState({
        home: f.home,
        runtimeDir: f.runtimeDir,
        repoRoot: f.repoRoot,
        dryRun: true,
        checkRunning: () => false,
      });
      expect(report.jcodeDir).toBe(resolve(join(f.home, ".jcode")));
      expect(report.jcodeDir).not.toBe(process.cwd());
      expect(report.taskDir).toBe(resolve(join(tmpdir(), "jcode-bg-tasks")));
      expect(report.taskDir).not.toBe(resolve(join(process.cwd(), "jcode-bg-tasks")));
    } finally {
      if (prevJcodeHome === undefined) delete process.env.JCODE_HOME;
      else process.env.JCODE_HOME = prevJcodeHome;
      if (prevTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmpdir;
    }
  });
});
