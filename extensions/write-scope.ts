import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, sep } from "node:path";

// Fail-closed write containment for scoped sessions (fleet workers).
// Opt-in: a session is scoped only if <cwd>/.pi/write-scope or $PI_WRITE_SCOPE
// declares allowed write prefixes (one path per line / colon-separated).
// No scope signal = unrestricted. Scope present but empty/unreadable = deny all
// writes. Containment against strays, not a security boundary — pair with
// pi-sandbox.sh for OS-level confinement.
//
// Scope is latched once at session_start from the session's own cwd, so a Bash
// `cd` into another checkout cannot re-derive a broader scope.

const FILE_TOOLS = new Set(["write", "edit"]);
const REDIR = /(?<![\d\->])&?\d?>>?\s*([^\s;&|<>()]+)/g;
const TEE = /\btee\b([^;&|<>()]*)/g;
const DEST_CMD = /\b(?:cp|mv|rsync|install|ln)\b((?:\s+[^\s;&|<>()]+)+)/g;
const DD_OF = /\bdd\b[^;&|]*?\bof=([^\s;&|<>()]+)/g;
const SED_I = /\bsed\s+(-[^\s;&|]*i[^\s;&|]*)((?:\s+[^\s;&|<>()]+)+)/g;

let scope: string[] | null = null;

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
		return;
	}
	const f = join(cwd, ".pi", "write-scope");
	if (!existsSync(f)) {
		scope = null; // unscoped — unrestricted
		return;
	}
	try {
		scope = parseScope(readFileSync(f, "utf8"), cwd);
	} catch {
		scope = []; // scoped but unreadable — fail closed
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

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		latchScope(ctx.cwd ?? process.cwd());
	});

	pi.on("tool_call", async (event, ctx) => {
		if (scope === null) return; // unscoped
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
