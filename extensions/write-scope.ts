import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";
import { pkgRoot } from "../lib/pkg-root.ts";

// Fail-closed write containment for sessions working the gantt pipeline —
// and, since the `/scope` command, for any session that declares a scope
// itself.
//
// Two conditions, BOTH required before a single write is blocked:
//
//   1. a scope exists — <cwd>/.pi/write-scope or $PI_WRITE_SCOPE declares
//      allowed write prefixes (one path per line / colon-separated), OR the
//      session set one itself via `/scope set`;
//   2. enforcement is ON — see enforcement() below.
//
// Either one missing = unrestricted. Containment against strays, not a
// security boundary — pair with pi-sandbox.sh for OS-level confinement. A
// session can always bypass its own scope: `/scope unlock` forces
// enforcement off for the rest of the session. That is intentional: this
// guard exists to catch stray writes from a well-behaved agent that is
// *wrongly scoped*, not to constrain a hostile one (the OS sandbox does
// that). The blocked-worker case — dispatched to an empty worktree but
// needing the main repo — is exactly the wrong-scope case `/scope` exists
// to fix in-flight, without a restart.
//
// Scope present but empty/unreadable, enforcement on = deny all writes.
//
// Scope is latched once at session_start from the session's own cwd, so a
// Bash `cd` into another checkout cannot re-derive a broader scope. A
// dispatch may grant ADDITIONAL prefixes via $PI_WRITE_SCOPE_EXTRA (same
// format); these merge into an already-scoped session so a worker
// dispatched to repo X can still write the board that governs it in repo Y,
// without losing worktree containment. Ignored when unscoped. `/scope set`
// replaces the latched scope in-memory for this session only — it does not
// mutate the file (the file is the dispatcher's contract; the command is
// the session's escape valve).

const FILE_TOOLS = new Set(["write", "edit"]);
const REDIR = /(?<![\d\->])&?\d?>>?\s*([^\s;&|<>()]+)/g;
const TEE = /\btee\b([^;&|<>()]*)/g;
const DEST_CMD = /\b(?:cp|mv|rsync|install|ln)\b((?:\s+[^\s;&|<>()]+)+)/g;
const DD_OF = /\bdd\b[^;&|]*?\bof=([^\s;&|<>()]+)/g;
const SED_I = /\bsed\s+(-[^\s;&|]*i[^\s;&|]*)((?:\s+[^\s;&|<>()]+)+)/g;

let scope: string[] | null = null;
// Where the latched scope came from — for `/scope status`.
let source: "env" | "file" | "command" | "none" = "none";

// Manual override layered on top of the live pipeline signal:
//   null  → follow the pipeline (default; enforcement = inPipeline())
//   "on"  → force enforcement ON, independent of the pipeline
//   "off" → force enforcement OFF (the `/scope unlock` bypass)
//
// Not latched at session_start: it is whatever the session last asked for.
// Starts null so the existing live-pipeline behaviour is unchanged until a
// command touches it.
let override: "on" | "off" | null = null;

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

// Enforcement is the live pipeline signal, unless a `/scope` command has
// pinned it. This is the seam that decouples scoping from the pipeline: the
// pipeline auto-enables enforcement (it *uses* scoping), but a session can
// turn it on (`/scope lock`) or off (`/scope unlock`) on its own authority.
function enforcement(): boolean {
	if (override === "off") return false;
	if (override === "on") return true;
	return inPipeline();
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
		source = "env";
	} else {
		const f = join(cwd, ".pi", "write-scope");
		if (!existsSync(f)) {
			scope = null; // unscoped — unrestricted
			source = "none";
		} else {
			try {
				scope = parseScope(readFileSync(f, "utf8"), cwd);
				source = "file";
			} catch {
				scope = []; // scoped but unreadable — fail closed
				source = "file";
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

// `/scope` — the session's own control surface over its write containment.
// The pipeline auto-enables enforcement; this command is the escape valve for
// the wrongly-scoped session (the blocked worker) and the on-ramp for using
// scoping outside the pipeline at all. Subcommands:
//
//   status          show scope, source, enforcement state (default)
//   set <paths...>  replace the allowed prefixes; enforces on
//   add <paths...>  append prefixes; enforces on
//   clear           drop the scope entirely (unrestricted)
//   unlock          bypass: force enforcement OFF for this session
//   lock            force enforcement ON (independent of the pipeline)
//   auto            restore default: follow the pipeline signal
//   reload          re-derive scope from file/env (after editing the file)
function registerScopeCommand(pi: ExtensionAPI): void {
	const say = (ctx: any, msg: string) =>
		(ctx as any)?.ui?.notify?.(msg, "info");

	const status = (ctx: any): string => {
		const enforced = enforcement();
		const lines: string[] = [];
		lines.push(
			`write-scope: ${enforced ? "ENFORCED" : "unrestricted"}`,
		);
		if (scope === null) {
			lines.push("  scope: none");
		} else if (scope.length === 0) {
			lines.push("  scope: (empty — fail closed when enforced)");
		} else {
			lines.push(`  scope (${source}):`);
			for (const p of scope) lines.push(`    ${p}`);
		}
		const mode =
			override === "off"
				? "unlocked (bypass)"
				: override === "on"
					? "locked (manual)"
					: "auto (follows pipeline)";
		lines.push(`  override: ${mode}`);
		lines.push(`  pipeline: ${inPipeline() ? "in" : "out"}`);
		return lines.join("\n");
	};

	pi.registerCommand("scope", {
		description:
			"Write-scope control: status|set|add|clear|unlock|lock|auto|reload. `unlock` bypasses containment for this session.",
		handler: async (args: string, ctx: any) => {
			const cwd = (ctx as any)?.cwd ?? process.cwd();
			const raw = String(args || "").trim();
			const sp = raw.indexOf(" ");
			const sub = (sp < 0 ? raw : raw.slice(0, sp)).toLowerCase();
			const rest = sp < 0 ? "" : raw.slice(sp + 1).trim();

			switch (sub) {
				case "":
				case "status": {
					say(ctx, status(ctx));
					return;
				}
				case "set": {
					if (!rest) {
						say(ctx, "usage: /scope set <path...>");
						return;
					}
					scope = parseScope(rest, cwd);
					source = "command";
					override = "on";
					say(
						ctx,
						`scope set to ${scope.length} prefix(es); enforcement ON (manual).`,
					);
					return;
				}
				case "add": {
					if (!rest) {
						say(ctx, "usage: /scope add <path...>");
						return;
					}
					const extra = parseScope(rest, cwd);
					scope = [...(scope ?? []), ...extra];
					source = "command";
					override = "on";
					say(
						ctx,
						`added ${extra.length} prefix(es); scope now ${scope.length}; enforcement ON (manual).`,
					);
					return;
				}
				case "clear": {
					scope = null;
					source = "none";
					override = null;
					say(ctx, "scope cleared — unrestricted.");
					return;
				}
				case "unlock": {
					override = "off";
					say(
						ctx,
						"write-scope UNLOCKED — enforcement off for this session. `/scope auto` or `/scope lock` to resume.",
					);
					return;
				}
				case "lock": {
					if (scope === null) {
						say(ctx, "no scope set; use `/scope set <path...>` first.");
						return;
					}
					override = "on";
					say(ctx, "write-scope LOCKED — enforcement on (manual).");
					return;
				}
				case "auto": {
					override = null;
					say(
						ctx,
						`override cleared — following pipeline (${inPipeline() ? "enforced" : "unrestricted"}).`,
					);
					return;
				}
				case "reload": {
					latchScope(cwd);
					override = null;
					say(
						ctx,
						scope === null
							? "reloaded — no scope (unrestricted)."
							: `reloaded — scope from ${source}, ${scope.length} prefix(es); following pipeline.`,
					);
					return;
				}
				default:
					say(
						ctx,
						"usage: /scope status|set <p...>|add <p...>|clear|unlock|lock|auto|reload",
					);
			}
		},
	});
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		latchScope(ctx.cwd ?? process.cwd());
		try {
			wireWorktreeHook();
		} catch {}
	});

	registerScopeCommand(pi);

	pi.on("tool_call", async (event, ctx) => {
		if (scope === null) return; // unscoped
		if (!enforcement()) return; // bypassed (unlock) or not in pipeline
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
					"write-scope: this session is scoped but has no allowed write prefixes; failing closed. `/scope unlock` to bypass, `/scope set <path>` to repoint.",
			};
		}
		for (const raw of targets) {
			const t = resolveTarget(raw, cwd);
			if (t && !inScope(t, prefixes)) {
				return {
					block: true,
					reason: `write-scope: ${t} is outside this session's scope. Allowed: ${prefixes.join(", ")}. \`/scope unlock\` to bypass, \`/scope set <path>\` to repoint.`,
				};
			}
		}
	});
}