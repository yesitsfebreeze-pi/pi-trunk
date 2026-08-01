#!/usr/bin/env bash
# fleet-worktree-setup — runs inside each worktree pi-subagents creates
# (worktree: true), right after `git worktree add`. Receives a JSON object on
# stdin: {version, repoRoot, worktreePath, agentCwd, branch, index, runId,
# baseCommit, agent}. Writes .pi/write-scope = the worktree path, so the
# write-scope guard confines every worker to its own worktree. Outputs {} on
# stdout (no synthetic paths). This is the keystone: zero per-launch wiring,
# every worktree-isolated worker is auto-contained.
set -eu

input="$(cat)"
worktreePath="$(printf '%s' "$input" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("worktreePath",""))' 2>/dev/null || true)"

if [ -n "$worktreePath" ]; then
	mkdir -p "$worktreePath/.pi" 2>/dev/null || true
	printf '%s\n' "$worktreePath" >"$worktreePath/.pi/write-scope" 2>/dev/null || true
fi

printf '{}'
