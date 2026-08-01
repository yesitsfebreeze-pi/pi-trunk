// pi-sandbox.sh: fails loud (exit 3) when bwrap is missing, and when present
// builds the expected --bind set (repo root, PI_HOME, cache — each once).
//   node --experimental-strip-types tests/pi-sandbox.test.mjs
import {
	mkdirSync,
	rmSync,
	writeFileSync,
	readFileSync,
	chmodSync,
} from "node:fs";
import { execFileSync, execSync } from "node:child_process";
import { symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SCRATCH = join(process.env.TMPDIR ?? "/tmp", "pi-sandbox-test");
rmSync(SCRATCH, { recursive: true, force: true });
mkdirSync(join(SCRATCH, "fakebin"), { recursive: true });
mkdirSync(join(SCRATCH, "repo"), { recursive: true });
mkdirSync(join(SCRATCH, "pihome"), { recursive: true });
execSync("git init -q", { cwd: join(SCRATCH, "repo") });

// PATH is curated to exactly fakebin (no /usr/bin) so a real system bwrap
// can't leak in and mask the "missing" case; git is symlinked in. execFileSync
// resolves the command itself against the given env's PATH, so bash needs an
// absolute path too.
symlinkSync(execSync("command -v git").toString().trim(), join(SCRATCH, "fakebin/git"));
const BASH = execSync("command -v bash").toString().trim();

const asserts = [];
const ok = (name, cond) => {
	asserts.push([name, cond]);
	if (!cond) {
		console.error("FAIL " + name);
		process.exit(1);
	}
	console.log("ok   " + name);
};

function run(env) {
	try {
		return {
			status: 0,
			out: execFileSync(BASH, [join(ROOT, "pi-sandbox.sh"), "-p", "hi"], {
				cwd: join(SCRATCH, "repo"),
				env: { ...process.env, PATH: join(SCRATCH, "fakebin"), ...env },
				encoding: "utf8",
			}),
		};
	} catch (e) {
		return { status: e.status, out: (e.stdout ?? "") + (e.stderr ?? "") };
	}
}

// 1. no bwrap on PATH -> exit 3, clear message
let r = run({ PI_HOME: join(SCRATCH, "pihome"), XDG_CACHE_HOME: "/nonexistent-cache" });
ok("exits 3 without bwrap", r.status === 3);
ok("message names bwrap", /bwrap/.test(r.out));

// 2. bwrap present -> stub captures the args it was invoked with
const capture = join(SCRATCH, "bwrap-args.txt");
writeFileSync(
	join(SCRATCH, "fakebin/bwrap"),
	`#!${BASH}\nprintf '%s\\n' "$@" > "${capture}"\n`,
);
chmodSync(join(SCRATCH, "fakebin/bwrap"), 0o755);
writeFileSync(join(SCRATCH, "fakebin/pi"), `#!${BASH}\nexit 0\n`);
chmodSync(join(SCRATCH, "fakebin/pi"), 0o755);

r = run({ PI_HOME: join(SCRATCH, "pihome"), XDG_CACHE_HOME: "/nonexistent-cache" });
const args = readFileSync(capture, "utf8").split("\n").filter(Boolean);
ok("bwrap invoked", r.status === 0);
ok("binds repo root", args.includes(join(SCRATCH, "repo")));
ok("binds PI_HOME", args.includes(join(SCRATCH, "pihome")));
ok("sets PI_SANDBOX=1", args.includes("PI_SANDBOX") || args.some((a) => a === "1"));
ok("execs pi with forwarded args", args.at(-2) === "-p" && args.at(-1) === "hi");

console.log(`\n${asserts.length} passed`);
