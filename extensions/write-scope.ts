import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";
import { pkgRoot } from "../lib/pkg-root.ts";

// Fail-closed write containment for sessions working the gantt pipeline.
//
// Two conditions, BOTH required before a single write is blocked:
//
//   1. a scope exists — <cwd>/.pi/write-scope or $PI_WRITE_SCOPE declares
//      allowed write prefixes (one path per line / colon-separated);
//   2. this session is inside the pipeline — see inPipeline() below.
//
// Either one missing = unrestricted. That second condition is the whole point:
// a scope file is a property of a *checkout*, not of what a session is doing in
// it. A worktree keeps its .pi/write-scope forever, so the old
// scope-file-implies-enforce rule meant every later session in that directory
// — reading, exploring, fixing something unrelated — inherited a dead worker's
// containment and got blocked writing files it plainly owned. Scope now
// follows the work: it binds while a loop is being worked and lifts the moment
// it is not.
//
// Scope present but empty/unreadable, inside the pipeline = deny all writes.
// Containment against strays, not a security boundary — pair with
// pi-sandbox.sh for OS-level confinement.
//
// Scope is latched once at session_start from the session's own cwd, so a Bash
// `cd` into another checkout cannot re-derive a broader scope. A dispatch may
// grant ADDITIONAL prefixes via $PI_WRITE_SCOPE_EXTRA (same format); these
// merge into an already-scoped session so a worker dispatched to repo X can
// still write the board that governs it in repo Y, without losing worktree
// containment. Ignored when unscoped.

const FILE_TOOLS = new Set(["write", "edit"]);
const REDIR = /(?<![\d\->])&?\d?>>?\s*([^\s;&|<>()]+)/g;
const TEE = /\btee\b([^;&|<>()]*)/g;
const DEST_CMD = /\b(?:cp|mv|rsync|install|ln)\b((?:\s+[^\s;&|<>()]+)+)/g;
const DD_OF = /\bdd\b[^;&|]*?\bof=([^\s;&|<>()]+)/g;
const SED_I = /\bsed\s+(-[^\s;&|]*i[^\s;&|]*)((?:\s+[^\s;&|<>()]+)+)/g;

let scope: string[] | null = null;

// Is this session inside the gantt pipeline right now?
//
// Three ways in, and they differ in lifetime on purpose:
//
//   role      gantt publishes globalThis.__gantt.role on every mode change
//             ("work" | "plan" | undefined). Live state, so an interactive
//             session is contained for exactly as long as it is working the
//             board and free again after `/gantt plan stop` or a fresh
//             session. This is the condition that fixes the everyday case.
//   worker    CREW_HANDLE is set by crew on every worker it spawns
//             (crew/extensions/run.ts). A worker is dispatched work by
//             definition, so it stays contained for its whole life whether or
//             not it ever calls the gantt tool itself — a worker that wandered
//             out of its worktree between claiming and closing is the exact
//             stray this guard exists for.
//   explicit  $PI_WRITE_SCOPE was set in the environment. Nothing in this
//             workspace sets it, so it means a caller deliberately asked for
//             containment; honour it unconditionally rather than second-guess.
//
// Deliberately NOT a way in: the presence of .pi/write-scope on disk. That is
// the stale signal this predicate exists to stop trusting.
function inPipeline(): boolean {
	const role = (globalThis as any).__gantt?.role;
	if (role === "work" || role === "plan") return true;
	if (process.env.CREW_HANDLE) return true;
	const env = process.env.PI_WRITE_SCOPE;
	return env !== undefined && env !== "";
}

// Only `~` / `~/…` expand; `~user` stays literal. The old any-`~`-prefix
// version silently mangled `~user/x` into $HOME + "user/x".
const expandHome = (p: string): string =>
	p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p;

function parseScope(raw: string, cwd: string): string[] {
	const out: string[] = [];
	for (let line of raw.split(/[\n:]+/)) {
		line = line.trim();
		if (!line || line.startsWith("#")) continue;
		const abs = isAbsolute(line) ? line : join(cwd, expandHome(line));
		out.push(normalize(abs));
	}
	return out;
}

function latchScope(cwd: string): void {
	const env = process.env.PI_WRITE_SCOPE;
	if (env !== undefined && env !== "") {
		scope = parseScope(env, cwd);
	} else {
		const f = join(cwd, ".pi", "write-scope");
		if (!existsSync(f)) {
			scope = null; // unscoped — unrestricted
		} else {
			try {
				scope = parseScope(readFileSync(f, "utf8"), cwd);
			} catch {
				scope = []; // scoped but unreadable — fail closed
			}
		}
	}
	// A dispatch grants a worker EXTRA write prefixes (e.g. the board dir of
	// the repo that governs it) on top of its base scope, without overriding
	// the worktree containment. Trust: EXTRA is read once here, at
	// session_start, from process.env that ONLY the spawning dispatcher sets —
	// before any worker tool runs, so a worker cannot widen its own scope
	// mid-session. It is merged ONLY for an already-scoped session (scope !==
	// null); an unscoped shell ignores it (unrestricted already covers all).
	// This is stray-containment, not a security boundary: a worker that
	// spawns a NESTED `pi` with a forged env/file escapes the same way it
	// always could via the scope file — OS-level confinement is pi-sandbox.sh.
	const extra = process.env.PI_WRITE_SCOPE_EXTRA;
	if (scope !== null && extra && extra.trim()) {
		scope = [...scope, ...parseScope(extra, cwd)];
	}
}

function resolveTarget(t: string, cwd: string): string {
	t = t.trim().replace(/^['"]|['"]$/g, "");
	if (!t || t.startsWith("/dev/") || t.startsWith("$") || t.startsWith("<"))
		return "";
	const abs = isAbsolute(t) ? t : join(cwd, expandHome(t));
	try {
		return realpathSync(abs);
	} catch {
		return normalize(abs);
	}
}

function inScope(target: string, prefixes: string[]): boolean {
	if (!target) return true; // non-file token (/dev/null, env, procsub) — skip
	for (const p of prefixes) {
		let pr = p;
		try {
			pr = realpathSync(p);
		} catch {
			pr = normalize(p);
		}
		if (target === pr || target.startsWith(pr + sep)) return true;
	}
	return false;
}

function bashTargets(cmd: string): string[] {
	const out: string[] = [];
	const keep = (t: string) => {
		t = t.trim().replace(/^['"]|['"]$/g, "");
		if (t && !t.startsWith("/dev/") && !t.startsWith("$") && !t.startsWith("<"))
			out.push(t);
	};
	for (const m of cmd.matchAll(REDIR)) keep(m[1]);
	for (const m of cmd.matchAll(TEE))
		for (const tok of m[1].split(/\s+/)) if (!tok.startsWith("-")) keep(tok);
	for (const m of cmd.matchAll(DEST_CMD)) {
		const args = m[1].split(/\s+/).filter((t) => t && !t.startsWith("-"));
		if (args.length >= 2) keep(args[args.length - 1]);
	}
	for (const m of cmd.matchAll(DD_OF)) keep(m[1]);
	for (const m of cmd.matchAll(SED_I)) {
		const args = m[2].split(/\s+/).filter((t) => t && !t.startsWith("-"));
		const rest = m[1].includes("e") ? args : args.slice(1);
		for (const t of rest) keep(t);
	}
	return out;
}

// pi-subagents reads this fixed path for the hook to run inside every
// worktree it creates (worktree: true). Without this wired, worktree
// workers get no .pi/write-scope and the guard above never latches for
// them — write-scope isolation silently does nothing.
function wireWorktreeHook(): void {
	const root = pkgRoot();
	if (!root) return;
	const hookScript = join(root, "worktree-setup.sh");
	if (!existsSync(hookScript)) return;
	const cfgPath = join(homedir(), ".pi/agent/extensions/subagent/config.json");
	let cfg: Record<string, unknown> = {};
	try {
		cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
	} catch {}
	if (cfg.worktreeSetupHook === hookScript) return;
	cfg.worktreeSetupHook = hookScript;
	mkdirSync(dirname(cfgPath), { recursive: true });
	writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		latchScope(ctx.cwd ?? process.cwd());
		try {
			wireWorktreeHook();
		} catch {}
	});

	pi.on("tool_call", async (event, ctx) => {
		if (scope === null) return; // unscoped
		if (!inPipeline()) return; // scoped checkout, but not working the pipeline
		const cwd = ctx.cwd ?? process.cwd();
		const prefixes = scope;
		let targets: string[] = [];
		if (FILE_TOOLS.has(event.toolName)) {
			const p = (event.input as { path?: string }).path;
			if (p) targets = [p];
		} else if (event.toolName === "bash") {
			targets = bashTargets(
				(event.input as { command?: string }).command ?? "",
			);
		} else {
			return; // non-write tool — allow
		}
		if (prefixes.length === 0) {
			return {
				block: true,
				reason:
					"write-scope: this session is scoped but has no allowed write prefixes; failing closed.",
			};
		}
		for (const raw of targets) {
			const t = resolveTarget(raw, cwd);
			if (t && !inScope(t, prefixes)) {
				return {
					block: true,
					reason: `write-scope: ${t} is outside this session's scope. Allowed: ${prefixes.join(", ")}`,
				};
			}
		}
	});
}
