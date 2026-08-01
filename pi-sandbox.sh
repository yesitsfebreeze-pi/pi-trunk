#!/usr/bin/env bash
# pi-sandbox — confine a pi session inside a bubblewrap sandbox.
# Host is read-only except the repo root and the pi config dir.
# Pair with the write-scope hook (per-session stray containment); this is the
# OS-level boundary. Containment, not a hard security sandbox.
#
# Usage: bash pi-sandbox.sh [pi args...]
#   e.g. bash pi-sandbox.sh -p "implement feature X"

set -eu

command -v bwrap >/dev/null 2>&1 || {
	echo "pi-sandbox: bwrap (bubblewrap) not found; install it to sandbox pi" >&2
	exit 3
}

root="$(git rev-parse --show-toplevel 2>/dev/null)" || root="$(pwd)"
pihome="${PI_HOME:-$HOME/.pi}"

binds=(--bind "$root" "$root")
# pi config must be writable (sessions, extensions state); bind it unless inside root.
case "$pihome/" in
"$root"/*) ;;
*) binds+=(--bind "$pihome" "$pihome") ;;
esac
# ~/.pi/agent/sessions etc. live under pihome — covered above. Add XDG cache if separate.
cache="${XDG_CACHE_HOME:-$HOME/.cache}"
case "$cache/" in
"$root"/* | "$pihome"/*) ;;
*) binds+=(--bind "$cache" "$cache") ;;
esac

exec bwrap \
	--ro-bind / / \
	--dev /dev --proc /proc --tmpfs /tmp \
	--die-with-parent --unshare-user \
	"${binds[@]}" \
	--setenv PI_SANDBOX 1 \
	--chdir "$root" \
	pi "$@"
