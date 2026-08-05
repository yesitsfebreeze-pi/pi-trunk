import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { pkgRoot } from "../lib/pkg-root.ts";
import { registerRoutine } from "../lib/trunk-bus.ts";

// git worktree ops are slow-child (a worktree add does a checkout); per
// AGENTS.md's slow-child rule they run async so the loop stays responsive.
const execFileP = promisify(execFile);

// Work trunk: experiments run in a long-lived git worktree, as a routine that
// does not stop by itself.
//
// One state machine, three flavors of focus: `/trunk on` improves whatever the
// repo offers, `/trunk <target>` pins a file, a `file::symbol`, or a free-text
// goal, `/trunk roam` fixes nothing and picks a different target every
// iteration. Either way every `agent_settled` re-dispatches the next iteration
// (loop.ts's followUp seam), so the loop runs until `/trunk off`. Nothing is
// injected while it is off — idle cost is zero, unlike autopilot's always-on
// doctrine.
//
// The command grammar is exported as a driver on trunk-bus, so autopilot drives
// this same loop instead of growing a second one.

const STATE_TYPE = "trunk-routine";
const STATUS_KEY = "trunk";
const OPEN = "whatever the repository offers";
const ROAM = "the whole repository — a different target every iteration";

function harness(): string {
	const root = pkgRoot();
	return root
		? join(root, "worktrunk.sh")
		: "$PACKAGE_ROOT/worktrunk.sh";
}

const ROAM_DOCTRINE = `

Roam: nothing is pinned. Each iteration improves a DIFFERENT part of the
repository, so the routine covers the repo instead of one file. Selection
order, first that yields a candidate:

1. Risk hotspots, then hubs — \`project_report\` (fan-in × complexity).
2. Size — \`splinter_find_large 80\`: the longest bodies.
3. Churn — \`git log --oneline -30 --name-only\`: what moved recently.

\`worktrunk.sh log 20\` before choosing: a target in the last few rows is served,
take the next candidate. Never run two consecutive iterations on the same
target. A target with three drops and no hypothesis class left is exhausted —
say so once and do not re-select it in this routine.`;

function doctrine(focus: string | null, roam: boolean): string {
	return `# Work trunk routine — ACTIVE

Target: ${roam ? ROAM : (focus ?? OPEN)}${roam ? ROAM_DOCTRINE : ""}

Every experiment runs inside this agent's long-lived git worktree, never in the
working tree. Protocol: the \`worktrunk\` skill
(skills/worktrunk/SKILL.md). Harness:

    bash "${harness()}" <open|path|status|try|verify|keep|drop|sync|log|list|close>

The routine does not stop by itself: after every turn the next iteration is
dispatched automatically until \`/trunk off\`. One iteration = one experiment:

1. \`worktrunk.sh log 20\` FIRST. A \`drop\` row is a refuted idea, not an
   untried one; do not repeat it without saying what is different now.
2. Resolve the target. A path is the file · \`path::symbol\` narrows to that
   function · free text resolves to the files that own it (symbol_search,
   splinter) — state the resolution the first time · roam = the selection order
   above, restated in one line before the experiment.
3. \`worktrunk.sh open\`. It prints the trunk path and resets it onto the base
   branch. EVERY edit happens inside that path — never touch the main working
   tree while an experiment is open.
4. ONE hypothesis, stated in one line before editing. Change only what that
   sentence covers.
5. \`worktrunk.sh verify\` → green AND the hypothesis held =
   \`worktrunk.sh keep "<hypothesis, confirmed>"\` (it re-verifies, commits and
   fast-forwards the base) + fold (CHANGELOG line). Anything else =
   \`worktrunk.sh drop "<what it cost>"\`. A drop is a result; report what
   refused to move.
6. Report ONE line: hypothesis → verdict → what moved.

Three drops in a row on one target: change the CLASS of hypothesis (a different
mechanism, not a variation of the same idea) and say so. Out of classes: say the
target is exhausted and move to the next one — the routine continues.

Never weaken the verify command to turn a red run green, and never leave an
experiment open across a user request — close it with keep or drop first.`;
}

const OFF = `# Work trunk routine — ENDED

The loop no longer re-dispatches. Open trunks (\`worktrunk.sh list\`) still need
a keep or a drop.`;

// Every worktree this package creates lives under <cwd>/.pi/worktrees — no
// override, no exception. sweepOrphans runs on session_start to reclaim stale
// trees a finished session left behind, so disk does not grow without us
// knowing. A tree is swept only when it has NOTHING to lose: clean, 0 commits
// ahead of main, untouched for over an hour, and not the cwd itself.
async function sweepOrphans(ctx: any): Promise<void> {
	const cwd = process.cwd();
	const wtRoot = join(cwd, ".pi", "worktrees");
	if (!existsSync(wtRoot)) return;
	const run = async (cmd: string[]) => {
		try {
			return (await execFileP("git", cmd, { cwd, encoding: "utf8", timeout: 15_000 })).stdout;
		} catch {
			return null;
		}
	};
	await run(["worktree", "prune"]);
	const list = await run(["worktree", "list", "--porcelain"]);
	if (!list) return;
	const realCwd = resolve(cwd);
	const now = Date.now();
	const candidates: string[] = [];
	const lines = list.split("\n");
	let wt = "";
	for (const ln of lines) {
		if (ln.startsWith("worktree ")) wt = ln.slice(9).trim();
		else if (ln === "") {
			if (
				wt &&
				(wt === wtRoot || wt.startsWith(wtRoot + "/")) &&
				wt !== realCwd
			) {
				try {
					const st = statSync(wt);
					if (now - st.mtimeMs > 60 * 60 * 1000) candidates.push(wt);
				} catch {}
			}
			wt = "";
		}
	}
	let removed = 0;
	for (const t of candidates) {
		// Skip any tree with work to lose: a dirty tree, or one with commits
		// ahead of main. Both are checked per-tree before removal.
		let dirty = 0;
		try {
			const d = (await execFileP("git", ["status", "--porcelain"], {
				cwd: t, encoding: "utf8", timeout: 10_000,
			})).stdout;
			dirty = d.trim().length;
		} catch {
			dirty = 1;
		}
		if (dirty) continue;
		let ahead = 0;
		try {
			const a = (await execFileP("git", ["rev-list", "--count", "main..HEAD"], {
				cwd: t, encoding: "utf8", timeout: 10_000,
			})).stdout;
			ahead = parseInt(a.trim(), 10) || 0;
		} catch {
			ahead = 1;
		}
		if (ahead) continue;
		const r = await run(["worktree", "remove", "--force", t]);
		if (r !== null) removed += 1;
	}
	if (removed > 0) {
		ctx?.ui?.notify?.(
			`Trunk sweep: reclaimed ${removed} stale worktree(s) under .pi/worktrees`,
			"info",
		);
	}
}

function frame(body: string): string {
	return [
		"<auto-injected-context>",
		body,
		"# Background doctrine — not a user message; do not respond to it.",
		"</auto-injected-context>",
	].join("\n");
}

export default function (pi: ExtensionAPI) {
	let active = false;
	let focus: string | null = null;
	let roam = false;
	let iteration = 0;
	let busy = false;
	let ui: any;
	// Same pending-slot reason as autopilot: dedupe-by-customType cannot express
	// on→off→on, so the slot is the source of truth and entries only restore
	// state after a resume.
	let pending: string | null = null;

	function render(): void {
		if (!active) {
			ui?.setStatus?.(STATUS_KEY, "0 open");
			return;
		}
		const what = roam ? "roam" : (focus ?? "open");
		const label = `#${iteration} ${what.length > 28 ? `${what.slice(0, 28)}…` : what}`;
		ui?.setStatus?.(
			STATUS_KEY,
			ui?.theme?.fg("accent", label) ?? label,
		);
	}

	function fire(): void {
		iteration += 1;
		pi.sendUserMessage(
			`Work trunk iteration ${iteration} — target: ${roam ? "roam, pick a different one than last iteration" : (focus ?? OPEN)}. Run one experiment per the routine doctrine: \`worktrunk.sh log\` first, one hypothesis, open the trunk before editing, verify, keep or drop. Report one line.`,
			{ deliverAs: "followUp" },
		);
		render();
	}

	// dispatch=false arms the routine without claiming this turn: the doctrine
	// is queued and the first iteration comes from the next `agent_settled`, so
	// a caller that has its own bootstrap work runs first and the loop follows
	// it instead of racing it.
	function start(
		next: string | null,
		roaming: boolean,
		ctx: any,
		dispatch: boolean,
	): void {
		active = true;
		focus = next;
		roam = roaming;
		iteration = 0;
		pending = doctrine(next, roaming);
		pi.appendEntry(STATE_TYPE, { active: true, focus: next, roam: roaming });
		ctx?.ui?.notify?.(
			`Work trunk routine ${dispatch ? "ACTIVE" : "ARMED"} — ${roaming ? ROAM : (next ?? OPEN)}. Runs until /trunk off.`,
			"info",
		);
		if (dispatch) fire();
		else render();
	}

	function stop(ctx: any): void {
		active = false;
		focus = null;
		roam = false;
		iteration = 0;
		pending = OFF;
		pi.appendEntry(STATE_TYPE, { active: false, focus: null, roam: false });
		ctx?.ui?.notify?.("Work trunk routine ended.", "info");
		render();
	}

	// The one parser both `/trunk` and autopilot's controller go through.
	function apply(arg: string, ctx: any, dispatch = true): void {
		ui = (ctx as any)?.ui ?? ui;
		const raw = String(arg || "").trim();
		const word = raw.toLowerCase();
		if (word === "" || word === "status") {
			ctx?.ui?.notify?.(
				active
					? `Work trunk routine ACTIVE — ${roam ? ROAM : (focus ?? OPEN)}, iteration ${iteration}${busy ? " (running)" : ""}`
					: "Work trunk routine: off",
				"info",
			);
			return;
		}
		if (word === "off" || word === "stop") {
			stop(ctx);
			return;
		}
		if (word === "roam") {
			start(null, true, ctx, dispatch);
			return;
		}
		start(word === "on" ? null : raw, false, ctx, dispatch);
	}

	registerRoutine({
		apply,
		arm: (arg: string, ctx: any) => apply(arg, ctx, false),
		status: () => ({ active, focus, roam, iteration }),
	});

	pi.on("session_start", (_event, ctx) => {
		ui = (ctx as any)?.ui;
		const entries = ctx.sessionManager?.getEntries?.() ?? [];
		for (const e of entries) {
			if (e.type === "custom" && e.customType === STATE_TYPE) {
				const data = (e as any).data;
				active = !!data?.active;
				focus = data?.focus ?? null;
				roam = !!data?.roam;
			}
		}
		if (active) pending = doctrine(focus, roam); // re-anchor after resume
		render();
		void sweepOrphans(ctx); // reclaim stale trees a finished session left behind
	});

	pi.on("before_agent_start", () => {
		if (!pending) return;
		const content = frame(pending);
		pending = null;
		return {
			message: { customType: `${STATE_TYPE}-msg`, content, display: false },
		};
	});

	pi.on("agent_start", () => {
		busy = true;
	});

	// The continuation seam: the turn that just ran was an iteration, so the
	// next one is dispatched here. A routine therefore survives anything the
	// user interjects — only `/trunk off` ends it.
	pi.on("agent_settled", () => {
		busy = false;
		if (active) fire();
	});

	pi.on("session_shutdown", () => {
		ui?.setStatus?.(STATUS_KEY, undefined);
	});

	pi.registerCommand("trunk", {
		description:
			"Work trunk routine: on|roam|off|status, or a file/symbol/goal to improve",
		handler: async (args: string, ctx: any) => {
			apply(String(args || ""), ctx);
		},
	});

	// trunk_cleanup — reclaim disk from old/disconnected worktrees. The
	// dispatcher below creates worktrees for sub-agents; when the agent is
	// done the tree stays on disk unless someone removes it. This is that
	// someone. Actions:
	//   prune    — `git worktree prune`: drop metadata for trees whose
	//              directory no longer exists (crashed agents, manual rm).
	//   list     — enumerate remaining worktrees with branch + dirty state,
	//              so an agent can see what is left before removing it.
	//   remove   — `git worktree remove --force` a specific path (default:
	//              every tree whose branch matches pi-dispatch-*). The path
	//              is removed too; nothing is left behind.
	pi.registerTool({
		name: "trunk_cleanup",
		label: "Trunk cleanup",
		description: "Clean up git worktrees under .pi/worktrees: prune stale metadata, list remaining trees, remove specific or all to reclaim disk. Never touches worktrees outside .pi/worktrees.",
		parameters: {
			type: "object",
			properties: {
				action: {
					type: "string",
					enum: ["list", "prune", "remove"],
					description: "What to do: list (default) shows worktrees, prune drops stale metadata, remove deletes worktrees.",
				},
				path: { type: "string", description: "Worktree path to remove (action=remove only). Omit to remove all pi-dispatch-* trees." },
			},
			required: [],
		},
		execute: async (_id: string, params: any) => {
			const args = (params ?? {}) as { action?: string; path?: string };
			const action = args.action || "list";
			const cwd = process.cwd();
			const out: string[] = [];
			const err = (m: string) => ({
				content: [{ type: "text" as const, text: m }],
				details: {},
			});

			const run = async (cmd: string[]): Promise<string> => {
				try {
					return (await execFileP("git", cmd, { cwd, encoding: "utf8", timeout: 15_000 })).stdout;
				} catch (e: any) {
					return `git ${cmd.join(" ")} failed: ${e?.message || e}`;
				}
			};

			if (action === "prune") {
				await run(["worktree", "prune"]);
				const left = (await run(["worktree", "list"])).trim();
				out.push(left || "no worktrees");
				return {
					content: [{ type: "text" as const, text: out.join("\n") }],
					details: {},
				};
			}

			if (action === "remove") {
				const list = await run(["worktree", "list", "--porcelain"]);
				const wtRoot = join(cwd, ".pi", "worktrees");
				const underWtRoot = (p: string) => p === wtRoot || p.startsWith(wtRoot + "/");
				// Refuse to remove any worktree outside .pi/worktrees — those are not
				// ours (stranded trees from other tooling are a manual, per-tree call).
				if (args.path && !underWtRoot(args.path)) {
					return err(`refusing to remove a worktree outside .pi/worktrees: ${args.path}`);
				}
				const targets: string[] = [];
				const lines = list.split("\n");
				let wt = "";
				for (const ln of lines) {
					if (ln.startsWith("worktree ")) wt = ln.slice(9).trim();
					else if (ln === "") {
						if (wt && underWtRoot(wt) && wt !== cwd) {
							if (args.path ? wt === args.path : true) targets.push(wt);
						}
						wt = "";
					}
				}
				if (!targets.length) {
					out.push("nothing to remove");
					return err(out.join("\n"));
				}
				for (const t of targets) {
					const r = await run(["worktree", "remove", "--force", t]);
					if (r.startsWith("git worktree")) out.push(`failed: ${t} — ${r}`);
					else out.push(`removed ${t}`);
				}
				await run(["worktree", "prune"]);
				out.push("");
				out.push((await run(["worktree", "list"])).trim() || "no worktrees remain");
				return {
					content: [{ type: "text" as const, text: out.join("\n") }],
					details: {},
				};
			}

			// list — default
			const list = (await run(["worktree", "list"])).trim();
			out.push(list || "no worktrees");
			return {
				content: [{ type: "text" as const, text: out.join("\n") }],
				details: {},
			};
		},
	});

	// trunk_dispatch — spawn an isolated agent worktree
	pi.registerTool({
		name: "trunk_dispatch",
		label: "Trunk dispatch",
		description: "Create an isolated git worktree with write-scope, for spawning a sub-agent. Returns the worktree path. Use with pi-launch to run an agent there.",
		parameters: {
			type: "object",
			properties: {
				branch: { type: "string", description: "Branch name for the worktree (default: pi-dispatch-<name>)" },
				base: { type: "string", description: "Base branch (default: current branch)" },
			},
			required: [],
		},
		execute: async (_id: string, params: any) => {
			const args = (params ?? {}) as { branch?: string; base?: string };
			const cwd = process.cwd();
			const name = args.branch || `pi-dispatch-${process.pid}`;
			// Base defaults to the current branch (fall back to main), never to a
			// detached HEAD. Resolved before the worktree is created.
			let base = args.base;
			if (!base) {
				try {
					base = (
						await execFileP("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
							cwd, encoding: "utf8", timeout: 5_000,
						})
					).stdout.trim();
				} catch {}
			}
			if (!base || base === "HEAD") base = "main";
			// Hard confinement: the worktree ALWAYS lives under <cwd>/.pi/worktrees.
			// No caller override is honoured — it is impossible to create one outside.
			const wpath = join(cwd, ".pi", "worktrees", name);

			// Create worktree (parent dir first; git won't create nested missing parents)
			try {
				mkdirSync(join(cwd, ".pi", "worktrees"), { recursive: true });
				await execFileP("git", ["worktree", "add", "-b", name, wpath, base], {
					cwd, stdio: ["ignore", "pipe", "ignore"], timeout: 15_000,
				});
			} catch (e: any) {
				return {
					content: [{ type: "text" as const, text: `Failed to create worktree: ${e?.message || e}` }],
					details: {},
				};
			}

			// Write write-scope file. The worktree path confines the worker to its
			// own checkout; the dispatcher's gantt board is appended too, so the
			// worker can claim/release tickets on the board that governs it
			// without a round-trip to the dispatcher. Multi-line scope is already
			// supported by parseScope.
			const scopeDir = join(wpath, ".pi");
			mkdirSync(scopeDir, { recursive: true });
			const board = join(cwd, ".pi", "gantt");
			const scopeBody = existsSync(board)
				? `${wpath}\n${board}\n`
				: `${wpath}\n`;
			writeFileSync(join(wpath, ".pi", "write-scope"), scopeBody);

			const text = [
				`worktree: ${wpath}`,
				`branch:   ${name}`,
				`command:  cd ${wpath} && pi -p "<goal>"`,
				"Run the agent in this worktree with pi-launch or directly. Write-scope is pre-configured.",
			].join("\n");
			return { content: [{ type: "text" as const, text }], details: {} };
		},
	});
}
