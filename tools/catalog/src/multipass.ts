import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { shortTempRoot, withIsolatedEnv } from "./isolation";

const base = "/home/ubuntu/.local/share/jcode-multipass";
const eligible = /^(?:VERSION\.txt|patches\/[^/]+\.patch|tools\/(?:package\.json|bun\.lock|tsconfig\.json|scripts\/isolate_config\.ts|catalog\/src\/[a-zA-Z0-9_-]+\.ts|evaluator\/src\/[a-zA-Z0-9_-]+\.ts)|customizations\/(?:plugins\/.*|workers\/(?:blueprints\/.*|evals\/scenarios\/.*)))$/;
const unsafe = /(?:^|\/)(?:\.git|\.env(?:\..*)?|node_modules|__pycache__|results|\.tools|\.patched-jcode)(?:\/|$)|(?:^|\/)(?:credentials?|secrets?|\.eval-settings)(?:[.\/_-]|$)/i;
const MAX_ARCHIVE = 256 * 1024 * 1024;

function checkName(value: string, what: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]{0,62}$/.test(value)) throw new Error(`invalid ${what}: ${value}`);
}
function checkPath(path: string): void {
  if (!path || path.startsWith("/") || path.includes("\\") || path.split("/").some(part => !part || part === "." || part === ".." || /[\x00-\x1f\x7f]/.test(part))) throw new Error(`unsafe archive path: ${JSON.stringify(path)}`);
}
function safeRead(root: string, path: string): { data: Buffer; mode: number } {
  checkPath(path);
  let parent = root;
  const parts = path.split("/");
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part);
    if (!lstatSync(parent).isDirectory()) throw new Error(`not a real directory: ${parent}`);
  }
  const full = join(root, path);
  const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`not a regular file: ${full}`);
    return { data: readFileSync(fd), mode: stat.mode & 0o111 ? 0o755 : 0o644 };
  } finally { closeSync(fd); }
}

// Write ordinary ustar records ourselves: no xattrs, ACLs, hardlinks or AppleDouble.
export function archiveForTransfer(entries: { path: string; data: Buffer; mode: number }[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    checkPath(entry.path);
    const path = Buffer.from(entry.path);
    let name = entry.path, prefix = "";
    if (path.length > 100) {
      const slash = entry.path.lastIndexOf("/", entry.path.length - 1);
      prefix = entry.path.slice(0, slash); name = entry.path.slice(slash + 1);
    }
    if (Buffer.byteLength(name) > 100 || Buffer.byteLength(prefix) > 155 || !name) throw new Error(`archive path too long: ${entry.path}`);
    const h = Buffer.alloc(512);
    const text = (at: number, size: number, value: string) => h.write(value, at, size, "utf8");
    const octal = (at: number, size: number, value: number) => { const s = value.toString(8); if (s.length > size - 1) throw new Error("archive field overflow"); text(at, size, s.padStart(size - 1, "0") + "\0"); };
    text(0, 100, name); octal(100, 8, entry.mode); octal(108, 8, 0); octal(116, 8, 0); octal(124, 12, entry.data.length); octal(136, 12, 0);
    h.fill(0x20, 148, 156); h[156] = 0x30; text(257, 6, "ustar\0"); text(263, 2, "00"); text(345, 155, prefix);
    octal(148, 8, h.reduce((sum, n) => sum + n, 0));
    blocks.push(h, entry.data, Buffer.alloc((512 - entry.data.length % 512) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  const total = blocks.reduce((n, b) => n + b.length, 0);
  if (total > MAX_ARCHIVE) throw new Error("archive exceeds size limit");
  return Buffer.concat(blocks);
}

// Treat guest output as untrusted; only regular files and directories in the two output trees are accepted.
function unpack(data: Buffer, root: string): void {
  if (data.length > MAX_ARCHIVE || data.length % 512) throw new Error("invalid results archive size");
  const entries: { path: string; bytes: Buffer }[] = [], seen = new Set<string>();
  let pos = 0, terminated = false;
  while (pos + 512 <= data.length) {
    const h = data.subarray(pos, pos + 512); pos += 512;
    if (h.every(n => n === 0)) { terminated = true; break; }
    const field = (start: number, len: number) => h.subarray(start, start + len).toString("utf8").replace(/\0.*$/s, "");
    const numeric = (start: number, len: number) => { const s = field(start, len).trim(); if (!/^[0-7]+$/.test(s)) throw new Error("invalid tar number"); return parseInt(s, 8); };
    const sum = numeric(148, 8); const copy = Buffer.from(h); copy.fill(0x20, 148, 156);
    if (copy.reduce((n, b) => n + b, 0) !== sum || field(257, 6) !== "ustar") throw new Error("invalid tar header");
    const prefix = field(345, 155); let path = (prefix ? prefix + "/" : "") + field(0, 100);
    const type = h[156]; if (type === 53 && path.endsWith("/")) path = path.slice(0, -1);
    checkPath(path);
    if (!/^(?:results|diagnostics)(?:\/|$)/.test(path) || seen.has(path)) throw new Error(`unexpected results path: ${path}`);
    seen.add(path);
    const size = numeric(124, 12);
    if ((type !== 0 && type !== 48 && type !== 53) || (type === 53 && size !== 0) || pos + size > data.length) throw new Error(`unsafe results entry: ${path}`);
    if (pos + Math.ceil(size / 512) * 512 > data.length) throw new Error("truncated results archive");
    if (type !== 53) entries.push({ path, bytes: Buffer.from(data.subarray(pos, pos + size)) });
    pos += Math.ceil(size / 512) * 512;
  }
  if (!terminated || data.subarray(pos).some(n => n !== 0)) throw new Error("unterminated results archive");
  for (const entry of entries) {
    const dest = join(root, entry.path);
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
    writeFileSync(dest, entry.bytes, { flag: "wx", mode: 0o600 });
  }
}

type LiveContext = { guest: string; scenario?: string };
function buildProvenance(output: Buffer): { action: "built" | "reused"; fingerprint: string; binaries: Record<string, string> } {
  try {
    const value = JSON.parse(output.toString("utf8"));
    const hash = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
    if (value?.schema !== 1 || value.input_schema !== 1 || value.status !== "success" ||
        (value.action !== "built" && value.action !== "reused") ||
        value.built !== (value.action === "built") || value.reused !== (value.action === "reused") ||
        !hash(value.fingerprint) || !hash(value.binaries?.jcode?.sha256) ||
        !hash(value.binaries?.["jcode-harness-api-bridge"]?.sha256)) throw new Error();
    return { action: value.action, fingerprint: value.fingerprint, binaries: {
      jcode: value.binaries.jcode.sha256,
      "jcode-harness-api-bridge": value.binaries["jcode-harness-api-bridge"].sha256,
    } };
  } catch { throw new Error("invalid build provenance from Multipass guest"); }
}
function liveFailure(stderr: string, context: LiveContext): string {
  let phase = "live evaluation";
  for (const line of stderr.split(/\r?\n/)) {
    let match = /^ERROR: settings preflight failed with exit status (\d{1,3}); no build was started$/.exec(line);
    if (match) { phase = `settings preflight failed with exit status ${match[1]}; no build was started`; break; }
    match = /^ERROR: worker evaluation build (failed|interrupted) with exit status (\d{1,3}|null); log=/.exec(line);
    if (match) { phase = `worker evaluation build ${match[1]} with exit status ${match[2]}`; break; }
    match = /^ERROR: worker evaluation failed with exit status (\d{1,3}); evidence=/.exec(line);
    if (match) { phase = `worker evaluation failed with exit status ${match[1]}`; break; }
  }
  return `guest=${context.guest} scenario=${context.scenario ?? "all"}: ${phase}`;
}

async function command(args: string[], cwd: string, env: NodeJS.ProcessEnv, quiet = false, live?: LiveContext): Promise<Buffer> {
  const child = spawn(args[0]!, args.slice(1), { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  const stdout: Buffer[] = [], stderr: Buffer[] = [];
  child.stdout.on("data", chunk => stdout.push(chunk)); child.stderr.on("data", chunk => stderr.push(chunk));
  const stop = () => child.kill("SIGTERM");
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
  try {
    const code = await new Promise<number>((done, fail) => { child.on("error", fail); child.on("close", (code) => done(code ?? 128)); });
    if (code !== 0) throw new Error(`${args[0]} ${args[1]} failed (${code})${live ? `: ${liveFailure(Buffer.concat(stderr).toString(), live)}` : quiet ? "" : `: ${Buffer.concat(stderr).toString().trim()}`}`);
    return Buffer.concat(stdout);
  } finally { process.off("SIGINT", stop); process.off("SIGTERM", stop); }
}

type Options = { root: string; guest: string; action: "setup" | "build" | "evaluate"; scenario?: string; executable?: string; platform?: string; clientHome?: string };
export async function multipass(options: Options): Promise<void> {
  const { guest, action, scenario } = options;
  checkName(guest, "guest name");
  if (scenario !== undefined && !/^[a-z0-9][a-z0-9-]{0,79}$/.test(scenario)) throw new Error(`invalid scenario: ${scenario}`);
  if (scenario !== undefined && action !== "evaluate") throw new Error("scenario is only valid for live evaluation");
  if ((options.platform ?? process.platform) !== "darwin") throw new Error("Multipass backend requires macOS");
  const root = resolve(options.root), exe = options.executable ?? "multipass";
  await withIsolatedEnv(async env => {
    if (options.clientHome) {
      const client = join(options.clientHome, "Library/Application Support/multipass-client-certificate");
      const destination = join(env.HOME!, "Library/Application Support/multipass-client-certificate");
      if (lstatSync(client, { throwIfNoEntry: false })) {
        if (!lstatSync(client).isDirectory()) throw new Error("Multipass client certificate path is not a real directory");
        mkdirSync(destination, { recursive: true, mode: 0o700 });
        for (const name of ["multipass_cert.pem", "multipass_cert_key.pem"]) {
          const source = join(client, name);
          const fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW);
          try {
            if (!fstatSync(fd).isFile()) throw new Error("Multipass client certificate must be a regular file");
            writeFileSync(join(destination, name), readFileSync(fd), { flag: "wx", mode: 0o600 });
          } finally { closeSync(fd); }
        }
      }
    }
    const safeEnv: Record<string, string> = { PATH: env.PATH!, HOME: env.HOME!, TMPDIR: env.TMPDIR! };
    const call = (args: string[], quiet = false, live?: LiveContext) => command([exe, ...args], root, safeEnv, quiet, live);
    const exec = (script: string, args: string[] = [], quiet = false, live?: LiveContext) => call(["exec", guest, "--", "bash", "-euo", "pipefail", "-c", script, "jcode", ...args], quiet, live);
    if (action === "setup") {
      await call(["launch", "26.04", "--name", guest, "--cpus", "4", "--memory", "8G", "--disk", "40G"]);
      await exec(`test "$(id -u)" != 0; test "$(uname -m)" = aarch64; . /etc/os-release; test "$ID" = ubuntu; test "$VERSION_ID" = 26.04
sudo -n apt-get update
sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y bubblewrap socat ripgrep git curl ca-certificates build-essential pkg-config libssl-dev cmake clang nodejs unzip python3
bwrap --unshare-user --unshare-pid --ro-bind / / --proc /proc --dev /dev -- /bin/true
curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable
curl -fsSL https://bun.sh/install | bash
"$HOME/.cargo/bin/rustc" --version; "$HOME/.bun/bin/bun" --version`);
      console.error(`Multipass guest ${guest} is ready`);
      return;
    }
    const runId = `run-${randomUUID()}`, run = `${base}/${runId}`, catalog = `${run}/catalog`;
    const temp = mkdtempSync(join(shortTempRoot(), "jcode-multipass-")); chmodSync(temp, 0o700);
    const stage = join(temp, "stage.tar"), returned = join(temp, "results.tar"), output = join(temp, "output");
    let runCreated = false, credentialAttempted = false, executionAttempted = false, primary: unknown;
    const credential = `${catalog}/customizations/workers/evals/config.toml`;
    try {
      const gitEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("GIT_")));
      Object.assign(gitEnv, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" });
      const index = (await command(["git", "-c", "core.excludesFile=/dev/null", "ls-files", "--stage", "-z"], root, gitEnv)).toString("utf8").split("\0").filter(Boolean);
      const entries = [], seen = new Set<string>();
      for (const record of index) {
        const match = /^(\d{6}) [0-9a-f]+ (\d)\t([\s\S]+)$/.exec(record);
        if (!match) throw new Error("invalid Git index record");
        const [, mode, stage, path] = match;
        if (!eligible.test(path!)) continue;
        if (stage !== "0" || seen.has(path!)) throw new Error(`unmerged or duplicate tracked input: ${path}`);
        seen.add(path!);
        if (unsafe.test(path!) || /\.(?:pem|key|p12|pfx|keystore)$/i.test(path!)) throw new Error(`ambiguous tracked input: ${path}`);
        if (mode !== "100644" && mode !== "100755") throw new Error(`unsupported tracked input type: ${path}`);
        entries.push({ path: path!, ...safeRead(root, path!) });
      }
      // The CLI imports its own adapter even before that new file is tracked.
      const adapter = "tools/catalog/src/multipass.ts";
      if (!seen.has(adapter)) entries.push({ path: adapter, ...safeRead(root, adapter) });
      if (!entries.some(e => e.path === "VERSION.txt") || !entries.some(e => e.path === "tools/catalog/src/cli.ts")) throw new Error("missing required catalog inputs");
      writeFileSync(stage, archiveForTransfer(entries), { mode: 0o600 });
      const version = entries.find(e => e.path === "VERSION.txt")!.data.toString("utf8").trim();
      if (!/^v\d+\.\d+\.\d+$/.test(version)) throw new Error("invalid stable version pin");
      const cache = `${base}/build-cache`;
      runCreated = true;
      await exec(`test "$(id -u)" != 0; test "$(uname -m)" = aarch64; . /etc/os-release; test "$ID" = ubuntu; test "$VERSION_ID" = 26.04; bwrap --unshare-user --unshare-pid --ro-bind / / --proc /proc --dev /dev -- /bin/true; umask 077; mkdir -p "$2/repo" "$2/evaluation" "$2/cargo-target"; mkdir "$1"; mkdir "$1/catalog"; test ! -e "$1/stage.tar"`, [run, cache]);
      await call(["transfer", stage, `${guest}:${run}/stage.tar`]);
      await exec(`cd "$1/catalog"; umask 022; tar --no-same-owner --no-same-permissions -xf "$1/stage.tar"; mkdir -p .tools; ln -s "$2/repo/.git" .git; ln -s "$2/evaluation" .tools/worker-eval; ln -s "$2/cargo-target" .tools/cargo-target; cd tools; export PATH="$HOME/.bun/bin:$HOME/.cargo/bin:/usr/local/bin:/usr/bin:/bin"; "$HOME/.bun/bin/bun" install --frozen-lockfile`, [run, cache]);
      if (action === "evaluate") {
        const info = lstatSync(join(root, "customizations/workers/evals/config.toml"));
        if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0 || (process.getuid && info.uid !== process.getuid())) throw new Error("evaluation config must be an owned private regular file");
        const config = safeRead(root, "customizations/workers/evals/config.toml").data;
        const local = join(temp, "config.toml"); writeFileSync(local, config, { mode: 0o600 });
        credentialAttempted = true;
        await exec(`umask 077; mkdir -p "$1"; test ! -e "$2"; (set -o noclobber; : > "$2"); chmod 600 "$2"; test "$(stat -c %a "$2")" = 600`, [`${catalog}/customizations/workers/evals`, credential]);
        await call(["transfer", local, `${guest}:${credential}`], true);
        await exec(`chmod 600 "$1"; test "$(stat -c %a "$1")" = 600`, [credential], true);
      }
      executionAttempted = true;
      const output = await exec(`cd "$1"; export PATH="$HOME/.bun/bin:$HOME/.cargo/bin:/usr/local/bin:/usr/bin:/bin"; bwrap --unshare-user --unshare-pid --ro-bind / / --proc /proc --dev /dev -- /bin/true; lock="$2"; shift 2; exec flock -n "$lock" bash -euo pipefail -c 'cache="$1"; version="$2"; shift 2; export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0; git -C "$cache/repo" init -q; git fetch --no-tags https://github.com/1jehuang/jcode.git "+refs/tags/$version:refs/jcode/upstream-tags/$version"; if [ "$1" = evaluate ]; then bun tools/scripts/isolate_config.ts -- bun tools/catalog/src/cli.ts sdk-sync; fi; exec bun tools/scripts/isolate_config.ts -- bun tools/catalog/src/cli.ts workers "$@"' jcode "$@"`, [catalog, `${base}/build.lock`, cache, version, action === "build" ? "build" : "evaluate", ...(scenario ? [scenario] : [])], action === "evaluate", action === "evaluate" ? { guest, scenario } : undefined);
      if (action === "build") console.log(JSON.stringify(buildProvenance(output)));
    } catch (error) { primary = error; }
    finally {
      if (credentialAttempted) {
        try { await exec(`rm -f -- "$1"; test ! -e "$1"`, [credential], true); }
        catch { const error = new Error(`credential cleanup failed: guest=${guest} path=${credential}`); primary = primary ? new AggregateError([primary, error], `${String(primary)}; ${error.message}`) : error; }
      }
      if (executionAttempted) {
        try {
          await exec(`umask 077; mkdir -p "$1/export/results" "$1/export/diagnostics"; if test -d "$1/catalog/customizations/workers/evals/results"; then cp -R "$1/catalog/customizations/workers/evals/results/." "$1/export/results/"; fi; if test -d "$1/catalog/.tools/worker-eval/builds"; then cp -R "$1/catalog/.tools/worker-eval/builds/." "$1/export/diagnostics/"; fi; if test -d "$1/catalog/.tools/worker-eval-provenance"; then cp -R "$1/catalog/.tools/worker-eval-provenance" "$1/export/diagnostics/provenance"; fi; tar --format=ustar -cf "$1/results.tar" -C "$1/export" results diagnostics`, [run], action === "evaluate");
          await call(["transfer", `${guest}:${run}/results.tar`, returned], action === "evaluate");
          mkdirSync(output, { mode: 0o700 }); unpack(readFileSync(returned), output);
          for (const [source, target] of [["results", "customizations/workers/evals/results"], ["diagnostics", `.tools/worker-eval/multipass/${runId}`]] as const) {
            const from = join(output, source); if (!lstatSync(from, { throwIfNoEntry: false })) continue;
            const destination = join(root, target);
            let dir = root;
            for (const part of target.split("/")) {
              dir = join(dir, part);
              try { mkdirSync(dir, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
              if (!lstatSync(dir).isDirectory()) throw new Error(`unsafe output directory: ${dir}`);
            }
            const copy = (dir: string, dest: string) => { for (const item of readdirSync(dir, { withFileTypes: true })) { const a = join(dir, item.name), b = join(dest, item.name); if (item.isDirectory()) { mkdirSync(b, { mode: 0o700 }); copy(a, b); } else writeFileSync(b, readFileSync(a), { flag: "wx", mode: 0o600 }); } };
            copy(from, destination);
            console.error(`Multipass ${source}: ${destination}`);
          }
        } catch (error) { primary = primary ? new AggregateError([primary, error], `${String(primary)}; results retrieval failed: ${String(error)}`) : error; }
      }
      if (runCreated) {
        try {
          await exec(`rm -rf -- "$1"`, [run], true);
        } catch (error) {
          console.error(`Multipass run cleanup warning (${guest}:${run}): ${String(error)}`);
        }
      }
      rmSync(temp, { recursive: true, force: true });
    }
    if (primary) throw primary;
  });
}
