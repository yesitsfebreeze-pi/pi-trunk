// Regression suite for pi-trunk — campaign loop + write-scope guard.
//
//   node --experimental-strip-types tests/trunk.test.mjs
//
// Copies both extensions + libs into a scratch package and asserts:
// /trunk registers and the campaign driver lands on the shared trunk-bus
// (same module instance), on/off drives the loop state, the write-scope
// guard blocks writes outside the declared tree and passes writes inside,
// and an unscoped session is untouched. worktree-setup.sh round-trips a
// worktreePath from stdin JSON into .pi/write-scope.
import { execSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SCRATCH = join(process.env.TMPDIR ?? "/tmp", "pi-trunk-test");

rmSync(SCRATCH, { recursive: true, force: true });
mkdirSync(join(SCRATCH, "extensions"), { recursive: true });
mkdirSync(join(SCRATCH, "lib"), { recursive: true });
writeFileSync(
	join(SCRATCH, "package.json"),
	JSON.stringify({ name: "pi-trunk", type: "module", pi: {} }),
);
for (const part of ["extensions/trunk.ts", "extensions/write-scope.ts"]) {
	writeFileSync(
		join(SCRATCH, part),
		readFileSync(join(ROOT, part), "utf8")
			.replace('"../lib/pkg-root"', '"../lib/pkg-root.ts"')
			.replace('"../lib/trunk-bus"', '"../lib/trunk-bus.ts"'),
	);
}
for (const part of ["lib/pkg-root.ts", "lib/trunk-bus.ts"])
	writeFileSync(join(SCRATCH, part), readFileSync(join(ROOT, part), "utf8"));
writeFileSync(
	join(SCRATCH, "worktree-setup.sh"),
	readFileSync(join(ROOT, "worktree-setup.sh"), "utf8"),
);

const results = [];
const check = (name, cond, extra = "") =>
	results.push(
		`${cond ? "PASS" : "FAIL"}  ${name}${extra ? ` — ${extra}` : ""}`,
	);

const makePi = () => {
	const handlers = new Map();
	const commands = new Map();
	const sent = [];
	return {
		handlers,
		commands,
		sent,
		on(name, fn) {
			if (!handlers.has(name)) handlers.set(name, []);
			handlers.get(name).push(fn);
		},
		registerCommand(name, spec) {
			commands.set(name, spec);
		},
		registerTool(spec) {
			// no-op for trunk_dispatch tool
		},
		sendUserMessage(text) {
			sent.push(text);
		},
		appendEntry() {},
	};
};
const fire = async (pi, name, event, ctx) => {
	let last;
	for (const fn of pi.handlers.get(name) ?? []) {
		const r = await fn(event, ctx);
		if (r !== undefined) last = r;
	}
	return last;
};

// ── trunk: /trunk + trunk-bus driver
const trunkPi = makePi();
(
	await import(pathToFileURL(join(SCRATCH, "extensions/trunk.ts")).href)
).default(trunkPi);
check("/trunk registered", trunkPi.commands.has("trunk"));

const bus = await import(pathToFileURL(join(SCRATCH, "lib/trunk-bus.ts")).href);
let driver = null;
try {
	driver = bus.trunkCampaign();
} catch {}
check("campaign driver registered on the bus", driver !== null);

const notes = [];
const uiCtx = {
	ui: { notify: (m) => notes.push(m), setStatus: () => {} },
	sessionManager: { getEntries: () => [] },
};
await fire(trunkPi, "session_start", {}, uiCtx);
driver.apply("fix the widget", uiCtx);
check("campaign active after target", driver.status().active === true);
check("focus latched", driver.status().focus === "fix the widget");
check(
	"first iteration dispatched",
	trunkPi.sent.some((t) => t.includes("Work trunk iteration 1")),
);
driver.apply("off", uiCtx);
check("off stops the campaign", driver.status().active === false);

// ── write-scope guard
const scoped = join(SCRATCH, "scoped");
mkdirSync(join(scoped, ".pi"), { recursive: true });
mkdirSync(join(scoped, "inside"), { recursive: true });
writeFileSync(join(scoped, ".pi/write-scope"), scoped + "\n");

const guardPi = makePi();
(
	await import(pathToFileURL(join(SCRATCH, "extensions/write-scope.ts")).href)
).default(guardPi);
const gctx = { cwd: scoped, ui: { notify: () => {} } };
await fire(guardPi, "session_start", {}, gctx);

const outside = await fire(
	guardPi,
	"tool_call",
	{ toolName: "write", input: { path: "/tmp/evil.txt", content: "x" } },
	gctx,
);
check("write outside scope blocked", outside?.block === true);
const inside = await fire(
	guardPi,
	"tool_call",
	{
		toolName: "write",
		input: { path: join(scoped, "inside/ok.txt"), content: "x" },
	},
	gctx,
);
check("write inside scope passes", inside?.block !== true);

// unscoped session: no latch, everything passes
const guardPi2 = makePi();
(
	await import(
		pathToFileURL(join(SCRATCH, "extensions/write-scope.ts")).href + "?fresh"
	)
).default(guardPi2);
const free = join(SCRATCH, "free");
mkdirSync(free, { recursive: true });
const fctx = { cwd: free, ui: { notify: () => {} } };
await fire(guardPi2, "session_start", {}, fctx);
const anywhere = await fire(
	guardPi2,
	"tool_call",
	{ toolName: "write", input: { path: "/tmp/fine.txt", content: "x" } },
	fctx,
);
check("unscoped session untouched", anywhere?.block !== true);

// ── worktree hook wiring: session_start writes pi-subagents' config so
// every worktree: true worker actually gets scoped
const fakeHome = join(SCRATCH, "fakehome");
mkdirSync(fakeHome, { recursive: true });
const prevHome = process.env.HOME;
process.env.HOME = fakeHome;
const guardPi3 = makePi();
(
	await import(
		pathToFileURL(join(SCRATCH, "extensions/write-scope.ts")).href + "?wire"
	)
).default(guardPi3);
await fire(guardPi3, "session_start", {}, { cwd: free, ui: { notify: () => {} } });
process.env.HOME = prevHome;
const subagentCfg = join(fakeHome, ".pi/agent/extensions/subagent/config.json");
check(
	"session_start wires the worktree-setup hook into pi-subagents config",
	existsSync(subagentCfg) &&
		JSON.parse(readFileSync(subagentCfg, "utf8")).worktreeSetupHook ===
			join(SCRATCH, "worktree-setup.sh"),
);

// ── worktree-setup.sh round trip
const wt = join(SCRATCH, "wt");
mkdirSync(wt, { recursive: true });
execSync(`bash ${join(ROOT, "worktree-setup.sh")}`, {
	input: JSON.stringify({ worktreePath: wt }),
});
check(
	"worktree-setup writes .pi/write-scope",
	existsSync(join(wt, ".pi/write-scope")) &&
		readFileSync(join(wt, ".pi/write-scope"), "utf8").trim() === wt,
);

for (const line of results) console.log(line);
const failed = results.filter((x) => x.startsWith("FAIL"));
if (failed.length) {
	console.error(`\n${failed.length} check(s) failed`);
	process.exit(1);
}
console.log("\nall trunk checks passed");
