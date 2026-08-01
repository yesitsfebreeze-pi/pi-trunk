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
- **lib/trunk-bus.ts** — the campaign driver seam other packages (autopilot)
  drive; copied in at extraction time, never imported across repos.

## Install

```
pi install git:github.com/yesitsfebreeze/pi-trunk
```

## Test

```
npm test
```
