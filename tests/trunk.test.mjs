// Regression suite for pi-trunk — routine loop + write-scope guard.
//
//   node --experimental-strip-types tests/trunk.test.mjs
//
// Copies both extensions + libs into a scratch package and asserts:
// /trunk registers and the routine driver lands on the shared trunk-bus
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
	writeFileSync(join(SCRATCH, part), readFileSync(join(ROOT, part), "utf8"));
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
	driver = bus.trunkRoutine();
} catch {}
check("routine driver registered on the bus", driver !== null);

const notes = [];
const uiCtx = {
	ui: { notify: (m) => notes.push(m), setStatus: () => {} },
	sessionManager: { getEntries: () => [] },
};
await fire(trunkPi, "session_start", {}, uiCtx);
driver.apply("fix the widget", uiCtx);
check("routine active after target", driver.status().active === true);
check("focus latched", driver.status().focus === "fix the widget");
check(
	"first iteration dispatched",
	trunkPi.sent.some((t) => t.includes("Work trunk iteration 1")),
);
driver.apply("off", uiCtx);
check("off stops the routine", driver.status().active === false);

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

// EXTRA merge: a scoped session gains additional prefixes via env, so a
// worker dispatched to repo X can write the board that governs it in repo Y.
const board = join(SCRATCH, "board");
mkdirSync(join(board, "gantt", "tickets"), { recursive: true });
const guardPiX = makePi();
(
	await import(
		pathToFileURL(join(SCRATCH, "extensions/write-scope.ts")).href + "?extra"
	)
).default(guardPiX);
const xctx = { cwd: scoped, ui: { notify: () => {} } };
process.env.PI_WRITE_SCOPE_EXTRA = board;
await fire(guardPiX, "session_start", {}, xctx);
delete process.env.PI_WRITE_SCOPE_EXTRA;
const toBoard = await fire(
	guardPiX,
	"tool_call",
	{ toolName: "write", input: { path: join(board, "gantt", "tickets", "t1.md"), content: "x" } },
	xctx,
);
check("EXTRA prefix lets scoped worker write the board", toBoard?.block !== true);
const stillOutside = await fire(
	guardPiX,
	"tool_call",
	{ toolName: "write", input: { path: "/tmp/still-evil.txt", content: "x" } },
	xctx,
);
check("EXTRA does not widen scope beyond base+extra", stillOutside?.block === true);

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

// worktree-setup appends the dispatcher's board dir so a worktree worker can
// claim/release tickets on the board that governs it.
const wt2 = join(SCRATCH, "wt2");
mkdirSync(wt2, { recursive: true });
const repoWithBoard = join(SCRATCH, "repo-board");
mkdirSync(join(repoWithBoard, ".pi", "gantt"), { recursive: true });
execSync(`bash ${join(ROOT, "worktree-setup.sh")}`, {
	input: JSON.stringify({ worktreePath: wt2, repoRoot: repoWithBoard }),
});
const wt2scope = readFileSync(join(wt2, ".pi/write-scope"), "utf8").trim().split("\n");
check(
	"worktree-setup appends board dir when repoRoot has one",
	wt2scope.length === 2 && wt2scope[0] === wt2 && wt2scope[1] === join(repoWithBoard, ".pi", "gantt"),
);

for (const line of results) console.log(line);
const failed = results.filter((x) => x.startsWith("FAIL"));
if (failed.length) {
	console.error(`\n${failed.length} check(s) failed`);
	process.exit(1);
}
console.log("\nall trunk checks passed");
