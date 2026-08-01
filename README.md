# pi-trunk

Worktree isolation for [pi](https://github.com/badlogic/pi-mono). One job —
experiments run in their own tree, writers stay in their lane — merged from
four former windmill homes (worktrunk, write-scope, worktree-setup,
lib/trunk-bus).

- **/trunk** — `<file|symbol|goal>` runs a measured experiment campaign in a
  per-agent git worktree: `worktrunk.sh log` first (a drop row is a refuted
  idea — don't retry it), one hypothesis, open, verify, keep or drop.
  `/trunk roam` picks a new target each iteration; `off` stops. Protocol:
  `skills/worktrunk/SKILL.md`, harness: `worktrunk.sh`.
- **write-scope** — opt-in guard: with `<cwd>/.pi/write-scope` (or
  `$PI_WRITE_SCOPE`) present, any write tool aimed outside the declared
  tree is blocked in-process.
- **worktree-setup.sh** — pi-subagents worktree hook: writes
  `.pi/write-scope = <worktreePath>` into each fresh worktree, so every
  isolated worker is auto-confined. Zero per-launch wiring.
- **`trunk_dispatch`** — tool: create an isolated git worktree with
  write-scope pre-configured, for spawning a sub-agent. Returns the worktree
  path, branch name, and a `pi -p` command to run the agent there. Use with
  `pi-launch` for background agent management.

## pi-sandbox.sh

OS-level containment complementing write-scope: `bash pi-sandbox.sh [pi args...]`
runs pi inside a bubblewrap sandbox — host read-only except the repo root
and the pi config dir. Requires `bwrap`. Pair, don't substitute: write-scope
is the per-session guard, this is the process boundary underneath it.

## Install

```
pi install git:github.com/yesitsfebreeze/pi-trunk
```

## Test

```
npm test
```
