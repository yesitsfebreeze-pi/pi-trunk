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
	const tools = new Map();
	const sent = [];
	return {
		handlers,
		commands,
		tools,
		sent,
		on(name, fn) {
			if (!handlers.has(name)) handlers.set(name, []);
			handlers.get(name).push(fn);
		},
		registerCommand(name, spec) {
			commands.set(name, spec);
		},
		registerTool(spec) {
			tools.set(spec.name, spec);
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
check("trunk_dispatch registered", trunkPi.tools.has("trunk_dispatch"));
check("trunk_cleanup registered", trunkPi.tools.has("trunk_cleanup"));
const dispatchProps = trunkPi.tools.get("trunk_dispatch")?.parameters?.properties || {};
check("trunk_dispatch has no `path` override", !("path" in dispatchProps));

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
//
// The guard enforces only while the session is inside the gantt pipeline, so
// every enforcement case below runs with gantt's published role set to "work".
// The gate itself is exercised further down, with the role cleared.
const scoped = join(SCRATCH, "scoped");
mkdirSync(join(scoped, ".pi"), { recursive: true });
mkdirSync(join(scoped, "inside"), { recursive: true });
writeFileSync(join(scoped, ".pi/write-scope"), scoped + "\n");

const wear = (role) => {
	(globalThis.__gantt ??= {}).role = role;
};
wear("work");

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

// ── the pipeline gate: a scope file is a property of the checkout, the loop is
// a property of the session. Same guard, same scope file, same target — only
// the published gantt role differs.
const evil = { toolName: "write", input: { path: "/tmp/evil.txt", content: "x" } };

wear(undefined);
check(
	"outside any loop, a scoped checkout writes anywhere",
	(await fire(guardPi, "tool_call", evil, gctx))?.block !== true,
);

wear("plan");
check(
	"plan loop enforces the same as work",
	(await fire(guardPi, "tool_call", evil, gctx))?.block === true,
);

wear("work");
check(
	"work loop enforces",
	(await fire(guardPi, "tool_call", evil, gctx))?.block === true,
);

// Leaving the loop lifts containment mid-session, without a restart — the
// everyday case: /gantt plan stop, then get on with unrelated work.
wear(undefined);
check(
	"leaving the loop lifts containment mid-session",
	(await fire(guardPi, "tool_call", evil, gctx))?.block !== true,
);

// A crew worker is dispatched work by definition, so it stays contained for its
// whole life even before it touches the gantt tool.
process.env.CREW_HANDLE = "w-test";
check(
	"crew worker contained with no role set",
	(await fire(guardPi, "tool_call", evil, gctx))?.block === true,
);
delete process.env.CREW_HANDLE;
check(
	"and free again once the worker marker is gone",
	(await fire(guardPi, "tool_call", evil, gctx))?.block !== true,
);

// An explicit $PI_WRITE_SCOPE means a caller asked for containment on purpose:
// honour it with no role and no worker marker. Latched at session_start, so a
// fresh guard instance is needed.
const guardPiE = makePi();
(
	await import(
		pathToFileURL(join(SCRATCH, "extensions/write-scope.ts")).href + "?explicit"
	)
).default(guardPiE);
process.env.PI_WRITE_SCOPE = scoped;
await fire(guardPiE, "session_start", {}, gctx);
check(
	"explicit $PI_WRITE_SCOPE enforces with no loop at all",
	(await fire(guardPiE, "tool_call", evil, gctx))?.block === true,
);
delete process.env.PI_WRITE_SCOPE;

wear("work");

// ── /scope command: the session's own control over its containment.
// guardPi is scoped (from file) and in a `work` loop, so writes outside
// `scoped` are blocked. The command is the escape valve + the on-ramp for
// using scoping with no pipeline at all.
const scopeCmd = guardPi.commands.get("scope");
check("/scope registered", scopeCmd !== undefined);
const capture = [];
const capCtx = { cwd: scoped, ui: { notify: (m) => capture.push(m) } };
const runScope = (arg) => scopeCmd.handler(arg, capCtx);

// status runs and reports enforced state
runScope("status");
check("/scope status reports ENFORCED", capture.some((m) => m.includes("ENFORCED")));

// unlock: the bypass. A previously-blocked write now passes.
runScope("unlock");
check(
	"/scope unlock bypasses containment",
	(await fire(guardPi, "tool_call", evil, gctx))?.block !== true,
);
// auto: restore default → pipeline (work) enforces again
runScope("auto");
check(
	"/scope auto re-enforces under the pipeline",
	(await fire(guardPi, "tool_call", evil, gctx))?.block === true,
);

// lock: enforce independently of the pipeline. Outside any loop now.
wear(undefined);
runScope("lock");
check(
	"/scope lock enforces with no pipeline",
	(await fire(guardPi, "tool_call", evil, gctx))?.block === true,
);
runScope("auto");
check(
	"/scope auto lifts containment outside the pipeline",
	(await fire(guardPi, "tool_call", evil, gctx))?.block !== true,
);

// set: repoint the scope mid-session. The blocked-worker fix — scope was
// the empty worktree, repoint at the real repo. Old scope now blocks; new
// scope passes.
const realRepo = join(SCRATCH, "real-repo");
mkdirSync(join(realRepo, "src"), { recursive: true });
runScope(`set ${realRepo}`);
check(
	"/scope set blocks the old scope path",
	(await fire(guardPi, "tool_call", evil, gctx))?.block === true,
);
check(
	"/scope set allows the new scope path",
	(await fire(
		guardPi,
		"tool_call",
		{ toolName: "write", input: { path: join(realRepo, "src/a.rs"), content: "x" } },
		gctx,
	))?.block !== true,
);

// add: append a prefix, keep enforcement.
const extraRepo = join(SCRATCH, "extra-repo");
mkdirSync(extraRepo, { recursive: true });
runScope(`add ${extraRepo}`);
check(
	"/scope add allows the appended prefix",
	(await fire(
		guardPi,
		"tool_call",
		{ toolName: "write", input: { path: join(extraRepo, "b.rs"), content: "x" } },
		gctx,
	))?.block !== true,
);

// clear: drop the scope entirely → unrestricted, even under the pipeline.
wear("work");
runScope("clear");
check(
	"/scope clear makes the session unrestricted",
	(await fire(guardPi, "tool_call", evil, gctx))?.block !== true,
);

// reload: re-derive from the file (still on disk pointing at `scoped`).
runScope("reload");
check(
	"/scope reload re-derives scope from the file",
	(await fire(guardPi, "tool_call", evil, gctx))?.block === true,
);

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

// ── confinement: trunk_dispatch ALWAYS places worktrees under .pi/worktrees,
// ignoring any `path` a caller tries to pass. And trunk_cleanup refuses to
// touch anything outside .pi/worktrees. This is the hard guarantee the package
// exists to make: it is impossible to create or remove a worktree elsewhere.
const gitRepo = join(SCRATCH, "gitrepo");
rmSync(gitRepo, { recursive: true, force: true });
mkdirSync(gitRepo, { recursive: true });
execSync("git init -q -b main", { cwd: gitRepo });
execSync('git config user.email t@t.tst && git config user.name t', { cwd: gitRepo });
writeFileSync(join(gitRepo, "f.txt"), "x");
execSync("git add -A && git commit -q -m init", { cwd: gitRepo });

const dispPi = makePi();
(
	await import(pathToFileURL(join(SCRATCH, "extensions/trunk.ts")).href + "?disp")
).default(dispPi);
const dispatch = dispPi.tools.get("trunk_dispatch");
const cwdSave = process.cwd();
process.chdir(gitRepo);
const dispOut = await dispatch.execute("id", {
	path: join(SCRATCH, "never-here"),
	branch: "pi-dispatch-test",
});
process.chdir(cwdSave);
const dispText = dispOut.content[0].text;
results.push(`${!dispText.startsWith("Failed") ? "PASS" : "FAIL"}  dispatch ignores a passed \`path\` override`);
results.push(`${dispText.includes(join(gitRepo, ".pi", "worktrees", "pi-dispatch-test")) ? "PASS" : "FAIL"}  dispatch worktree lands under .pi/worktrees`);
results.push(`${!existsSync(join(SCRATCH, "never-here")) ? "PASS" : "FAIL"}  dispatch did NOT create at the overridden path`);
const wtList = execSync(`git -C "${gitRepo}" worktree list`, { encoding: "utf8" });
results.push(`${wtList.includes(join(".pi", "worktrees", "pi-dispatch-test")) ? "PASS" : "FAIL"}  git sees the worktree under .pi`);
execSync(`git -C "${gitRepo}" worktree remove --force "${join(gitRepo, ".pi", "worktrees", "pi-dispatch-test")}"`, { stdio: "ignore" });
execSync(`git -C "${gitRepo}" branch -D pi-dispatch-test`, { stdio: "ignore" });

// trunk_cleanup refuses to remove a worktree outside .pi/worktrees — stranded
// trees from other tooling are a manual, per-tree call, never this tool's job.
const cleanPi = makePi();
(
	await import(pathToFileURL(join(SCRATCH, "extensions/trunk.ts")).href + "?clean")
).default(cleanPi);
const cleanCwdSave = process.cwd();
process.chdir(gitRepo);
const refuseOut = await cleanPi.tools.get("trunk_cleanup").execute("id", {
	action: "remove",
	path: join(SCRATCH, "outside-tree"),
});
process.chdir(cleanCwdSave);
results.push(`${refuseOut.content[0].text.includes("refusing") ? "PASS" : "FAIL"}  cleanup refuses a path outside .pi/worktrees`);

for (const line of results.slice(-7)) console.log(line);
const failed = results.filter((x) => x.startsWith("FAIL"));
if (failed.length) {
	console.error(`\n${failed.length} check(s) failed`);
	process.exit(1);
}
console.log("\nall trunk checks passed");
