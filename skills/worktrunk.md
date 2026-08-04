---
name: worktrunk
description: Run a change as an experiment in a long-lived git worktree — open, edit, verify, keep or drop. Use before any non-trivial edit, and for every iteration of a `/trunk` routine.
use_when: about to make a non-trivial edit, or running a `/trunk` routine — try the change in a worktree first, keep or drop on verdict
---

# worktrunk — try it in the trunk, not in the tree

The working tree is where finished work lives. Experiments go in the trunk: a
long-lived git worktree, one per agent, reset onto the base branch every time
an experiment closes. A kept experiment fast-forwards the base branch; a
dropped one leaves no trace but a log row.

Harness (`$PACKAGE_ROOT/agent/capabilities/worktrunk/worktrunk.sh`):

    open · path · status · try <cmd> · verify · keep <msg> · drop [note]
    sync · log [n] · list · close

## One iteration

1. **Read the log.** `worktrunk.sh log 20`. A `drop` row is a refuted idea, not
   an untried one — do not repeat it without saying what is different now.
2. **Open.** `worktrunk.sh open` prints the trunk path and resets it onto the
   base branch. Every edit from here on happens **inside that path**. Editing
   the main tree during an experiment is the one thing this capability exists
   to prevent.
3. **State one hypothesis**, in one line, before editing. Change only what that
   sentence covers. A second idea is a second experiment.
4. **Verify.** `worktrunk.sh verify` runs the repo's own gate
   (`$WORKTRUNK_VERIFY` → `.pi/ci.sh` → `npm test`). No gate resolves → write
   one before experimenting; an unverifiable experiment has no verdict.
5. **Decide.**
   - Green *and* the hypothesis held → `worktrunk.sh keep "<hypothesis,
     confirmed>"`. It verifies again, commits, and fast-forwards the base.
   - Anything else → `worktrunk.sh drop "<what it cost>"`. A drop is a result,
     not a failure — report the thing that refused to move.
6. **Report one line:** hypothesis → verdict → what moved.

Both verdicts leave the trunk clean and synced, ready for the next iteration.

## Rules

- Never edit the main working tree while an experiment is open.
- Never weaken the verify command to turn a red run green. Fix the change or
  drop it.
- `keep` refusing with "base moved" means someone committed while you
  experimented: `worktrunk.sh sync`, then redo the experiment on the new base.
- Three drops in a row on one target: change the **class** of hypothesis — a
  different mechanism, not a variation of the same idea — and say so. Out of
  classes: the target is exhausted, say it once and move on.
- One agent, one trunk. Set `WORKTRUNK_AGENT` when several agents share a repo;
  the branch name follows it, so nothing is contested.

## Choosing a target when nothing is pinned

First that yields a candidate:

1. Risk hotspots, then hubs — `project_report` (fan-in × complexity).
2. Size — `splinter_find_large 80`: the longest bodies.
3. Churn — `git log --oneline -30 --name-only`: what moved recently.

`worktrunk.sh log 20` first: a target in the recent rows is served, take the
next candidate. Never two consecutive iterations on the same target.
