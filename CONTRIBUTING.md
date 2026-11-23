# Contributing

## Checks

```bash
npm run check   # typecheck, every test, whitespace, fix-commit trailers
```

## Every behavior fix names its scenario

A bug in what the bot does is fixed once, and the scenario suite
([`eval/README.md`](eval/README.md)) keeps it fixed. A commit whose subject
starts `fix:` or `fix(<area>):` and touches `src/skills/`, `src/minecraft/`
or `src/agent/` (tests aside) ends with one of these trailers:

```text
Scenario: eval/scenarios/<id>.yaml
```

The scenario reproduces the bug: it must **fail on the commit before the
fix and pass with it**. Check both sides before committing, e.g. with a
worktree of the parent:

```bash
git worktree add --detach ../parent HEAD~1 && ln -s "$PWD/node_modules" ../parent/node_modules
npm run eval -- --scenario <id> --repeat 3 --agent-root ../parent   # expect 0/3
npm run eval -- --scenario <id> --repeat 3                          # expect 3/3
git worktree remove --force ../parent
```

```text
Eval-Exempt: <one-line reason>
```

Use this when a scenario cannot show the bug, and say why: log or trace
wording only, a race the harness cannot stage, a dependency on the live
world's history. "No time" is not a reason.

`scripts/check-fix-scenarios.mjs` checks the trailers of `origin/main..HEAD`
(the last commit when there is no remote) as part of `npm run check`. For now
it only warns; `--strict` makes it fail, and it becomes part of the check
once the owner agrees.

Commits made by a coding agent end with the agent's `Co-Authored-By:` line
after these trailers.
