#!/usr/bin/env bash
# fleet-worktree-setup — runs inside each worktree pi-subagents creates
# (worktree: true), right after `git worktree add`. Receives a JSON object on
# stdin: {version, repoRoot, worktreePath, agentCwd, branch, index, runId,
# baseCommit, agent}. Writes .pi/write-scope = the worktree path, plus the
# dispatcher's gantt board dir when it exists, so the write-scope guard
# confines every worker to its own worktree AND lets it claim/release
# tickets on the board that governs it. Outputs {} on stdout (no synthetic
# paths). Zero per-launch wiring: the file lands in every fresh worktree.
#
# The file alone no longer enforces anything — write-scope.ts also requires the
# session to be inside the gantt pipeline (a `work`/`plan` role, `$CREW_HANDLE`,
# or an explicit `$PI_WRITE_SCOPE`). That is deliberate: a worktree keeps this
# file forever, and a later unrelated session in the same checkout should not
# inherit a finished worker's containment.
set -eu

input="$(cat)"
worktreePath="$(printf '%s' "$input" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("worktreePath",""))' 2>/dev/null || true)"
repoRoot="$(printf '%s' "$input" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("repoRoot",""))' 2>/dev/null || true)"

if [ -n "$worktreePath" ]; then
	mkdir -p "$worktreePath/.pi" 2>/dev/null || true
	{
		printf '%s\n' "$worktreePath"
		if [ -n "$repoRoot" ] && [ -d "$repoRoot/.pi/gantt" ]; then
			printf '%s/.pi/gantt\n' "$repoRoot"
		fi
	} >"$worktreePath/.pi/write-scope" 2>/dev/null || true
fi

printf '{}'

