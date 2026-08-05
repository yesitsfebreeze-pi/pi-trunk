#!/usr/bin/env bash
# worktrunk — experiments run in a long-lived git worktree, never in your tree.
#
#   open    create or reuse this agent's trunk, reset onto the base branch
#   try     run a command inside the trunk
#   verify  run the repo's verify command inside the trunk
#   keep    verify, commit, fast-forward the base branch onto the result
#   drop    reset the trunk back to base — the idea is refuted, say why
#   sync    the same reset with no verdict: start the next experiment clean
#
# One trunk per agent (WORKTRUNK_AGENT, default `solo`): two agents editing the
# same file get two checkouts and two branches, never one contested file.
#
# Worktrees live under $MAIN/.pi/worktrees/<agent>/ — inside the repo but
# gitignored, so an experiment cannot be committed by accident and disk stays
# reclaimable from one place. Per-agent bookkeeping (base, log) is machine-local
# under $XDG_STATE_HOME/worktrunk/<repo>/<agent>/. Deps: git + bash.
set -u

AGENT="$(printf '%s' "${WORKTRUNK_AGENT:-solo}" | tr -c 'A-Za-z0-9._-' '-')"

die() {
	printf 'worktrunk: %s\n' "$*" >&2
	exit 1
}

usage() {
	cat <<'EOF'
usage: worktrunk.sh <command> [args]

  open            create/reuse this agent's trunk, reset onto the base branch
  path            print the trunk directory
  status          base, branch, changed files, commits ahead
  try <cmd>...    run a command inside the trunk
  verify          run the verify command inside the trunk
  keep <msg>      verify, commit, fast-forward the base branch onto it
  drop [note]     reset the trunk to base, recording the refuted idea
  sync            reset the trunk to base with no verdict
  log [n]         last n verdicts across every agent (default 10)
  list            every trunk of this repo
  close           remove this agent's worktree and branch

verify command, first that resolves:
  $WORKTRUNK_VERIFY · .pi/ci.sh · npm test (when package.json declares one)

The base is the branch the main checkout is on when `open` runs. Remotes are
fetched best-effort; the base itself is never moved for you.
EOF
	exit 2
}

[ $# -ge 1 ] || usage

top="$(git rev-parse --show-toplevel 2>/dev/null)" || die "not a git repository"
[ -n "$top" ] || die "not a git repository"
common="$(cd "$top" && git rev-parse --git-common-dir)" || die "not a git repository"
case "$common" in
/*) ;;
*) common="$top/$common" ;;
esac
MAIN="$(cd "$common/.." && pwd -P)" || die "cannot resolve the main worktree"

SLUG="$(basename "$MAIN")-$(printf '%s' "$MAIN" | cksum | cut -d' ' -f1)"
STATE="${XDG_STATE_HOME:-$HOME/.local/state}/worktrunk/$SLUG"
WTDIR="$MAIN/.pi/worktrees"
TRUNK="$WTDIR/$AGENT"
META="$STATE/$AGENT/base"
LOG="$STATE/log"
BRANCH="worktrunk/$AGENT"

need_trunk() {
	[ -e "$TRUNK/.git" ] || die "no trunk for '$AGENT' — worktrunk.sh open"
}

base_branch() {
	if [ -s "$META" ]; then
		head -n1 "$META"
	else
		git -C "$MAIN" symbolic-ref --quiet --short HEAD 2>/dev/null
	fi
}

# The trunk is the only thing this script is ever allowed to reset. If it has
# somehow become the main worktree, stop rather than discard real work.
guard_disposable() {
	local real
	real="$(cd "$TRUNK" && pwd -P)" || die "trunk missing — worktrunk.sh open"
	[ "$real" != "$MAIN" ] || die "refusing to reset the main worktree"
}

fetch_remotes() {
	git -C "$MAIN" remote | grep -q . || return 0
	git -C "$MAIN" fetch --quiet --all >/dev/null 2>&1 || true
}

reset_trunk() {
	local base
	base="$(base_branch)"
	[ -n "$base" ] || die "no base branch recorded — worktrunk.sh open"
	guard_disposable
	git -C "$TRUNK" reset --hard "$base" --quiet || die "reset onto '$base' failed"
	git -C "$TRUNK" clean -qfd || die "clean failed"
}

log_row() {
	mkdir -p "$STATE"
	printf '%s\t%s\t%s\t%s\n' \
		"$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$AGENT" "$1" "$2" >>"$LOG"
}

verify_cmd() {
	if [ -n "${WORKTRUNK_VERIFY:-}" ]; then
		printf '%s' "$WORKTRUNK_VERIFY"
	elif [ -f "$TRUNK/.pi/ci.sh" ]; then
		printf 'bash .pi/ci.sh'
	elif [ -f "$TRUNK/package.json" ] &&
		grep -q '"test"[[:space:]]*:' "$TRUNK/package.json"; then
		printf 'npm test'
	fi
}

cmd_open() {
	local base
	base="$(git -C "$MAIN" symbolic-ref --quiet --short HEAD)" ||
		die "the main checkout is in detached HEAD — check out a branch first"
	mkdir -p "$WTDIR"
	mkdir -p "$STATE/$AGENT"
	if ! git -C "$MAIN" check-ignore -q "$WTDIR" 2>/dev/null; then
		printf 'worktrunk: WARN %s is not gitignored — add "/.pi/worktrees/" to .gitignore\n' "$WTDIR" >&2
	fi
	git -C "$MAIN" worktree prune
	if [ ! -e "$TRUNK/.git" ]; then
		[ -e "$TRUNK" ] && die "$TRUNK exists and is not a worktree — remove it"
		git -C "$MAIN" worktree add -B "$BRANCH" "$TRUNK" "$base" >/dev/null 2>&1 ||
			die "could not create the trunk at $TRUNK"
	fi
	printf '%s\n' "$base" >"$META"
	fetch_remotes
	reset_trunk
	printf 'trunk  %s\nbase   %s\nbranch %s\n' "$TRUNK" "$base" "$BRANCH"
	printf 'next: edit inside the trunk, then keep "<what improved>" or drop "<why not>"\n'
}

cmd_status() {
	need_trunk
	local base changed ahead
	base="$(base_branch)"
	changed="$(git -C "$TRUNK" status --porcelain | wc -l | tr -d ' ')"
	ahead="$(git -C "$TRUNK" rev-list --count "$base..HEAD" 2>/dev/null || echo 0)"
	printf 'agent   %s\ntrunk   %s\nbase    %s\nbranch  %s\nchanged %s\nahead   %s\n' \
		"$AGENT" "$TRUNK" "$base" "$BRANCH" "$changed" "$ahead"
}

cmd_try() {
	need_trunk
	[ $# -gt 0 ] || die "try needs a command"
	(cd "$TRUNK" && "$@")
}

cmd_verify() {
	need_trunk
	local cmd
	cmd="$(verify_cmd)"
	[ -n "$cmd" ] ||
		die "no verify command — set WORKTRUNK_VERIFY, or add .pi/ci.sh"
	printf 'verify: %s\n' "$cmd" >&2
	(cd "$TRUNK" && eval "$cmd")
}

cmd_keep() {
	need_trunk
	local msg="$*" base
	[ -n "$msg" ] || die "keep needs a message — what got better"
	git -C "$TRUNK" add -A || die "git add failed"
	git -C "$TRUNK" diff --cached --quiet &&
		die "the trunk matches base — nothing to keep"
	cmd_verify || die "verify failed — not better; worktrunk.sh drop \"<why>\""
	git -C "$TRUNK" commit -q -m "$msg" || die "commit failed"
	base="$(base_branch)"
	git -C "$MAIN" merge --ff-only "$BRANCH" >/dev/null 2>&1 ||
		die "'$base' moved since open — worktrunk.sh sync, then redo the experiment"
	log_row keep "$msg"
	reset_trunk
	printf 'kept: %s\n' "$msg"
}

cmd_drop() {
	need_trunk
	local note="${*:-no reason recorded}"
	log_row drop "$note"
	reset_trunk
	printf 'dropped: %s\n' "$note"
}

cmd_log() {
	local n="${1:-10}"
	[ -f "$LOG" ] || {
		printf 'no verdicts yet\n'
		return 0
	}
	tail -n "$n" "$LOG"
}

cmd_list() {
	local d name changed found=0
	[ -d "$WTDIR" ] || {
		printf 'no trunks\n'
		return 0
	}
	for d in "$WTDIR"/*/; do
		d="${d%/}"
		[ -e "$d/.git" ] || continue
		found=1
		name="$(basename "$d")"
		changed="$(git -C "$d" status --porcelain | wc -l | tr -d ' ')"
		printf '%s\t%s\tchanged %s\n' "$name" "$d" "$changed"
	done
	[ "$found" -eq 1 ] || printf 'no trunks\n'
}

cmd_close() {
	if [ -e "$TRUNK/.git" ]; then
		git -C "$MAIN" worktree remove --force "$TRUNK" >/dev/null 2>&1 ||
			rm -rf "$TRUNK"
	fi
	git -C "$MAIN" worktree prune
	git -C "$MAIN" branch -D "$BRANCH" >/dev/null 2>&1
	rm -rf "$STATE/$AGENT"
	printf 'closed %s\n' "$AGENT"
}

command="$1"
shift
case "$command" in
open) cmd_open ;;
path)
	need_trunk
	printf '%s\n' "$TRUNK"
	;;
status) cmd_status ;;
try) cmd_try "$@" ;;
verify) cmd_verify ;;
keep) cmd_keep "$@" ;;
drop) cmd_drop "$@" ;;
sync)
	need_trunk
	fetch_remotes
	reset_trunk
	printf 'trunk reset onto %s\n' "$(base_branch)"
	;;
log) cmd_log "$@" ;;
list) cmd_list ;;
close) cmd_close ;;
*) usage ;;
esac
