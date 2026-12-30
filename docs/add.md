# `voidflow add`

Write one starter file (or a few) into a repo, and nothing else.

```sh
npx @taraxvoid/voidflow add security         # SECURITY.md
npx @taraxvoid/voidflow add SECURITY.md      # the same, by path
npx @taraxvoid/voidflow add ci zizmor        # more than one
npx @taraxvoid/voidflow add biome --diff     # compare yours with voidflow's
```

It works in any git repo, set up with voidflow or not. To set up a whole repo,
use [`voidflow init`](init.md).

`add` is experimental: its flags may change in a minor
([`STABILITY.md`](../STABILITY.md#experimental)).

## What it does

- **It writes right away.** `--dry-run` shows the plan instead.
- **It never replaces your file.** If one you named exists and differs, nothing
  is written and it exits 1. `--diff` shows the difference, `--force`
  overwrites. As with `init`, `.gitignore`, `package.json` and `pyproject.toml` are merged, and
  an existing `voidflow.config.ts`, `.gitleaks.toml`, `fnox.toml`, PR template
  or agent-task form is kept.
- **It never changes GitHub.** When a file relies on a setting, it prints the
  command that turns the setting on. `SECURITY.md`, for example, sends
  reporters to private vulnerability reporting: add `pvr` to `settings.enable`
  in [`voidflow.config.ts`](config.md#settings) and run
  `voidflow apply settings`.
- **Files go next to `voidflow.config.ts`**, or in the git root without one,
  from whichever directory you run it.

## Flags

| Flag | Effect |
|---|---|
| `--kind site\|node-tool\|py-tool` | which version of a file to write, for the ones that differ by kind; read from `voidflow.config.ts` when there is one. Without either, a repo with a `pyproject.toml` and no `package.json` is a `py-tool` |
| `--dry-run` | show what would be written |
| `--diff` | show how an existing file differs from voidflow's; writes nothing |
| `-f`, `--force` | overwrite the named files where they differ |
| `--repo owner/name` | the GitHub repo (default: the `origin` remote) |
| `--owner @handle` | CODEOWNERS owner (default: the repo owner when it is a user) |
| `--pin-sha` | pin voidflow's workflows to the release commit SHA |
| `--no-color` | no ANSI colors |

## Files

`voidflow add --help` lists every name and its path; [init](init.md#files)
describes the files. All of `init`'s are there except `agentic` (deps-review,
[deprecated](agentic.md#moving-off-deps-review)).

A few need more than the one file:

- `zizmor` also writes `.github/arbitre.yaml`, which carries the same pin
  policy. `actions-lock` writes both, and `actions-relock` writes those and
  `actions-lock`. If you already have one of these extra files and it differs,
  it is left alone, even with `--force`, and a note says so.
- `zizmor`, `arbitre` and the lock workflows can also rename an old
  `jactionlint` pin in `mise.toml` to `arbitre` ([actions.lock](init.md#actionslock)).
- `actions-lock` does not run `gh actions-lock`, which rewrites the pins in
  your other workflows. It prints the command, and so does adding a workflow to
  a repo that already has an `actions.lock`.
- `agent-dispatch` is compiled with gh-aw, which writes its `.lock.yml` and
  `.github/aw/`.
