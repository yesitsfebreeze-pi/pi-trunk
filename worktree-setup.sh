#!/usr/bin/env bash
# fleet-worktree-setup — runs inside each worktree pi-subagents creates
# (worktree: true), right after `git worktree add`. Receives a JSON object on
# stdin: {version, repoRoot, worktreePath, agentCwd, branch, index, runId,
# baseCommit, agent}. Writes .pi/write-scope = the worktree path, plus the
# dispatcher's gantt board dir when it exists, so the write-scope guard
# confines every worker to its own worktree AND lets it claim/release
# tickets on the board that governs it. Outputs {} on stdout (no synthetic
# paths). This is the keystone: zero per-launch wiring, every worktree-
# isolated worker is auto-contained.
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

