# pi-trunk

Worktree isolation for [pi](https://github.com/badlogic/pi-mono). One job —
experiments run in their own tree, writers stay in their lane — merged from
four former windmill homes (worktrunk, write-scope, worktree-setup,
lib/trunk-bus).

- **/trunk** — `<file|symbol|goal>` runs a measured experiment routine in a
  per-agent git worktree: `worktrunk.sh log` first (a drop row is a refuted
  idea — don't retry it), one hypothesis, open, verify, keep or drop.
  `/trunk roam` picks a new target each iteration; `off` stops. Protocol:
  `skills/worktrunk/SKILL.md`, harness: `worktrunk.sh`.
- **write-scope** — guard that binds to the *work*, not to the directory. It
  blocks a write outside the declared tree only when **both** hold: a scope
  exists (`<cwd>/.pi/write-scope` or `$PI_WRITE_SCOPE`) **and** enforcement
  is on. The pipeline auto-enables enforcement three ways:
  `globalThis.__gantt.role` is `work` or `plan` (gantt publishes it on every
  mode change, so containment lifts the moment you leave the loop — no
  restart), `$CREW_HANDLE` is set (a crew worker is dispatched work by
  definition and stays contained for its whole life), or `$PI_WRITE_SCOPE` was
  set deliberately by a caller.

  The presence of a scope *file* is deliberately **not** enough. A worktree
  keeps its `.pi/write-scope` forever, so the old rule meant every later
  session in that checkout inherited a finished worker's containment and got
  blocked writing files it plainly owned.
- **/scope** — the session's own control over its containment, layered on top
  of the pipeline signal. The escape valve for a wrongly-scoped session (the
  worker dispatched to an empty worktree but needing the main repo) and the
  on-ramp for using scoping with no pipeline at all:
  - `/scope unlock` — bypass: force enforcement **off** for this session.
  - `/scope lock` — force enforcement **on**, independent of the pipeline.
  - `/scope auto` — restore default (follow the pipeline).
  - `/scope set <paths...>` — repoint the allowed prefixes mid-session
    (in-memory; does not mutate the file).
  - `/scope add <paths...>` — append prefixes.
  - `/scope clear` — drop the scope entirely (unrestricted).
  - `/scope reload` — re-derive from file/env after editing it.
  - `/scope status` — show scope, source, enforcement state.

  This is stray-containment, not a security boundary: a session can always
  unlock itself. OS-level confinement is `pi-sandbox.sh`.
- **worktree-setup.sh** — writes `.pi/write-scope = <worktreePath>` into
  each fresh worktree, so every isolated worker is auto-confined. `trunk_dispatch`
  mirrors this script's logic directly; a future worktree host can point at it
  explicitly. (Previously wired as a `pi-subagents` `worktreeSetupHook`, but
  that host is no longer installed — see D8 in `docs/improvements.md`.)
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
