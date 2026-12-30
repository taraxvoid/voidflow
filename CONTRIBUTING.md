# Contributing

## Setup

```sh
mise install   # tools pinned in mise.toml
bun install    # prepare script runs `lefthook install`
```

## Checks

`just validate` runs everything CI (`.github/workflows/ci.yml`) runs:

- `just lint`: every linter below, plus gitleaks
  - `just lint-ts`: Biome lint and format check (`bun run lint`)
  - `just lint-workflows`: arbitre, including shellcheck on workflow `run:` steps
  - `just lint-actions`: check-jsonschema on workflows and `actions/**/action.yml`
  - `just lint-shell`: shellcheck on `run:` steps in composite actions
    (`scripts/shellcheck-actions.ts`)
- `just check`: typecheck with tsc (`bun run check`)
- `just test`: unit tests (`bun run test`). CI also runs
  `test/init-first-run.test.ts`, which scaffolds a site, a tool and a Python tool and
  runs what their CI would; locally that is `just first-run`
- `just security`: zizmor (online, as in CI); `just security-offline` is the pre-push variant

`just format` applies Biome's fixes. The TypeScript steps are package.json
scripts named like a voidflow caller's (`lint` is Biome, `check` is the
typecheck), and the recipes wrap them.

lefthook runs Biome (fixing staged files), the typecheck and the workflow and
action linters on `pre-commit`, and zizmor and the tests on `pre-push`.

Third-party actions are pinned by `.github/workflows/actions.lock`, not inline
SHAs: reference a full version tag (`@v1.2.3`) and run `gh actions-lock` after
adding or changing any `uses:`, then commit `actions.lock` with the workflow.
`verify-lockfile.yml` runs `gh actions-lock --verify` on pull requests and
weekly. Use `--relock` to advance moved refs, and never run `--accept-moved`
from automation. zizmor requires a ref pin (`.github/zizmor.yml`) and Renovate
bumps the tags; digest pinning is off in the preset because the lockfile holds
the commits.

`agent-dispatch.md` is this repo's own [agent dispatch](docs/agentic.md)
caller; gh-aw compiles it to `agent-dispatch.lock.yml`. After changing it, run
`gh aw compile --strict` and commit both files with `.github/aw/`. A bare
`gh actions-lock` rewrites the SHA pins in that generated file to tags and
`agentic-locks` then fails, so pass the hand-written workflows instead, as
`relock-actions.yml` does. A new workflow goes in the lists there too.

`verify-lockfile.yml` and `relock-actions.yml` are also the source of the
caller templates `init --enable-actions-lock` / `--enable-actions-relock`
write: run `just templates` after changing either.

### Running CI locally

`just dry-run` runs `ci.yml` under [`act`](https://github.com/nektos/act)
(needs Docker). Extra args pass through, e.g. `just dry-run -j validation`.

- Run it from a plain clone, not a git worktree. `act` copies the tree without
  resolving the worktree's `.git` pointer, so `git ls-files` steps see no files
  and pass vacuously.
- Colima works: `.actrc` already disables the docker socket mount.

## Starter templates

`voidflow init` copies the files under `templates/` (`common/`,
`node-tool/`, `site/`, `py-tool/`). They're generated: edit `scripts/build-templates.ts` (or a source it
reads, such as `mise.toml`, the README snippets or `bunfig.toml`), then run
`just templates`. `test/templates.test.ts` fails when the committed templates
differ from a fresh build. `.gitignore` templates are stored as `gitignore`
because `npm pack` drops files named `.gitignore`. `{{version}}`, `{{sha}}`,
`{{kind}}`, `{{cron_minute}}` and `{{repo}}` are filled in when `init` runs.

## Branches and commits

Feature PRs target `main`. Use [Conventional Commits](https://www.conventionalcommits.org);
they drive version bumps and the changelog. See [`RELEASING.md`](RELEASING.md)
for the release flow.

## Branch rulesets

[`rulesets/index.ts`](rulesets/index.ts) holds the ruleset shape and the plan
logic. Each repo says what it wants in the `rulesets` section of its own
[`voidflow.config.ts`](docs/config.md): its `kind`'s defaults with any field
overridden, or its rulesets spelled out in full when its protection doesn't
fit the tiers. A repo without the file is never touched. Run the verbs inside
the repo, with `gh` as an admin of it:

```sh
vf="bunx @taraxvoid/voidflow@<version>"
$vf plan rulesets             # diff the repo against its config
$vf check rulesets            # exit 1 on drift
$vf apply rulesets            # create/update to match
$vf apply rulesets --prune    # also delete rulesets listed under `retire`
```

To require a merge queue on `main`, set `mergeQueue: true` in the `rulesets`
section. GitHub only offers merge queues on public repos owned by an
organization, and on private org repos with Enterprise Cloud, so leave it off
elsewhere. The repo's CI must also run on `merge_group`, or the required
checks never report and the queue stalls. `apply rulesets` refuses, before
writing anything, a repo that asks for a queue but isn't org-owned; a private
org repo without Enterprise Cloud is left to GitHub's API to reject.

To limit which branches can deploy to a GitHub environment, list it under
`environments` with the tiers whose branches may use it:

```ts
// voidflow.config.ts
export default {
    kind: 'node-tool',
    rulesets: {
        tiers: ['main', 'prerelease', 'maintenance'],
        environments: { npm: ['main', 'prerelease', 'maintenance'] },
    },
} satisfies VoidflowConfig
```

The plan compares each one against an explicit branch list (`main` resolves
to the repo's default branch, `maintenance` to `release/*`); apply creates a
missing environment, sets "selected branches", adds and deletes branch
policies to match, and keeps the environment's wait timer, reviewers and
admin bypass. It never uses "protected branches only": GitHub decides that
from classic branch protection, not rulesets, and lets every branch deploy
when a repo has none, which is the case for every repo whose protection
comes from here. Environments not listed are left alone.

To make a deployment wait for an approval before its job can read the
environment's secrets, write the entry as an object with `reviewers`:

```ts
environments: {
    prod: { tiers: ['main'], reviewers: ['taraxvoid'] },
    // No tiers: the branch policy is left as it is, so PR branches can
    // still deploy here.
    preview: { reviewers: ['taraxvoid'] },
},
```

`reviewers` takes up to 6 user logins or org teams (`'org/team-slug'`);
any one of them can approve. Apply looks each one up to get its id, so a team
needs a token that can read the org's teams (`read:org` for `gh auth`, or
organization Members: read for a fine-grained token).
`preventSelfReview: true` stops whoever triggered the deployment from
approving it; it defaults to false, which a repo with one maintainer needs,
or nobody can approve. The plan reports reviewers added or removed, apply
sets them, and `reviewers: []` removes them. An entry without `reviewers`
keeps the environment's reviewers as they are, and one without `tiers`
keeps its branch policy (an environment `tiers` names accepts only those
branches, never a PR's). Reviewers on `prod` cost one approval per release;
on `preview` they gate every push to every PR, so keep that for repos where
a leaked preview token matters more than the wait.

GitHub offers required reviewers on public repos on every plan, but on
private and internal repos only with GitHub Enterprise. For a private repo
owned by a personal account, or by an org whose plan (readable by org owners)
is not Enterprise, the plan prints the environment's reviewers as
`skipped-plan`, never as drift, and apply leaves them alone.

Rulesets not in the config are reported and left alone. Repos where the API
returns 403 (private repos on a plan without rulesets) are skipped and listed.

Drift shows up when someone runs `check`; nothing applies on its own.
Applying stays a manual `apply` from the repo's checkout.

## Cloudflare deploy tokens as code

[`cloudflare/tokens.ts`](cloudflare/tokens.ts) holds the config shape and the
plan logic; each repo lists its account and envs in the `cloudflare` section
of its own [`voidflow.config.ts`](docs/config.md#cloudflare-tokens), one
token per env. Each token is owned by its env's account and scoped to
one Worker (the Workers Editor role on it), plus Workers Routes Write on the
zones of its routes only, with a 90-day expiry. An env whose Worker lives in
another account sets its own `account`; otherwise it uses the repo's. A
separate account is not needed to keep a preview token off prod: a separate
Worker in the same account is enough (see
[Where the secret goes](#where-the-secret-goes)).

The Worker and zones come from the repo's own wrangler config on its default
branch (`wrangler.jsonc`, or the env's `wrangler` path), read the way wrangler
reads it: the `env.<name>` block named like the env if there is one (or
`wranglerEnv`), else the top level. Each route's host maps to the account zone
it sits in, so a route added to wrangler shows up as drift on the next plan,
and a host in none of the account's zones fails the plan. An env can still
spell out `worker` and `zones` instead; `zones: []` grants none, e.g. for a
Worker Preview token, which deploys no routes.

### D1

No deploy token gets D1. Cloudflare scopes D1 Write to the account, not to a
database, so a token with it could write every database in the account,
production included. A Worker that uses D1 does two things instead:

- **Pins each binding's `database_id`.** Binding a database needs only Editor
  on the Worker. Without the id, `wrangler deploy` resolves the binding through
  the D1 API (automatic provisioning: look the database up by name, or create
  it), and the token fails with Authentication error 10000.
- **Migrates through its binding.** The Worker creates and migrates its own
  tables at runtime, idempotently, rather than CI running
  `wrangler d1 migrations apply`.

The plan flags each D1 binding with no `database_id`, in the env's block and
its `previews`, as drift, with the id to pin when the account lists it.
`apply` writes the ids it found into this checkout's wrangler config (JSONC
only, comments kept), the way wrangler offers to write back the ids it
provisions; commit and merge that, since the plan reads the default branch's.
A database that does not exist yet is created once with your own login
(`cf d1 create --name <name>`; see
[Your own login](#your-own-login) for keeping `cf` on the right account).

An env that still sets `d1` fails the config check: the field is gone.

### KV

No deploy token gets KV either, for the same reason: Cloudflare grants KV write
for the whole account. Pin each binding's `id`. Without one, `wrangler deploy`
keeps the namespace the live Worker already binds under that name, and
otherwise tries to create one and fails with Authentication error 10000.

**Astro sites: pin `SESSION`.** The Cloudflare adapter adds a `SESSION` KV
binding with no `id` to the built config when yours does not declare it, so it
never shows in `wrangler.jsonc`. Create the namespace once with your own login
and declare the binding in each env that deploys:

```jsonc
"kv_namespaces": [{ "binding": "SESSION", "id": "<namespace id>" }]
```

Two checks look for this:

- `plan tokens` flags a KV binding with no `id` in the env's block and its
  `previews`, as drift, or as a note when the live Worker already has it. It
  also notes a live `SESSION` the config does not declare. It reads the source
  config, so any other binding the build adds stays invisible to it.
- `cloudflare-deploy` reads the config the deploy uses, the build's output
  included, with the repo's own wrangler. It fails before deploying, naming the
  binding, when a KV, D1 or R2 binding has no resource id, the live Worker has
  nothing to inherit and the job's token is refused that resource type.

You rarely have to copy an id. Running `wrangler deploy` in a terminal with
your own login writes the ids of the namespaces it creates into the config, for
bindings the config declares. `apply tokens` covers what that leaves out, from
the live Worker: bindings the deploy inherited, and `SESSION` when it is not
declared. It edits this checkout's config (JSONC only, comments kept); commit
and merge that. It never fills in `previews`, which need their own namespaces.

### Where the secret goes

By default each env's token goes into an environment secret,
`CLOUDFLARE_API_TOKEN` in the GitHub environment named like the env. Only
jobs with `environment: <env>` read it, so the environment's deployment
branch policy (`main` only for `prod`) is what keeps a pull request job from
reading the prod token. `apply tokens` does not set that policy; list the env
under `rulesets.environments` in the same file (see
[Branch rulesets](#branch-rulesets)) so `plan rulesets` reports it. That is the recommended shape: one deploy job for
`main` with `environment: prod`, one for pull requests with
`environment: preview`.

```ts
envs: [
    { env: 'prod' },                // Worker and zones from wrangler.jsonc
    { env: 'preview', zones: [] },  // env.preview's Worker, no routes (once merged: see First preview)
],
```

A repo that deploys without environments sets `secret: 'repo'` on one env: its
token goes into the repository secret, which every job reads. Only one env
per repo can do that, and `voidflow check` reports it until the env also says
why in `secretReason`. When every env uses environments, a plan reports a
leftover repository `CLOUDFLARE_API_TOKEN` (a pre-voidflow token that jobs
without an environment still deploy with), and `--prune` deletes it along
with the `retire` tokens.

The `preview` environment has to accept PR branches, so anyone who can push
a branch can read its token. Cloudflare has no Preview-only permission, so
what that token can reach is set by which Worker it is scoped to:

- **Previews of the prod Worker** (no `env.preview` block in wrangler):
  the token is scoped to the prod Worker and can deploy to prod.
- **Previews of a separate Worker** (recommended): add an `env.preview`
  block, with no routes and its own `previews` block, and pass
  `env: preview` to `cloudflare-preview`. The Previews then live under
  `<name>-preview` (`wrangler preview --env preview`), and the token above
  resolves to that Worker from the same block, so it has no rights on the
  prod Worker. Both Workers can stay in one account.

To also gate who can use it, give `preview` required reviewers and no tiers
under `rulesets.environments`, `preview: { reviewers: [...] }` (see
[Branch rulesets](#branch-rulesets)); tiers would limit it to their branches
and shut PRs out. Every push to a PR then waits for an approval before its
Preview deploys.

```jsonc
// wrangler.jsonc
{
    "name": "site",
    "routes": [{ "pattern": "example.com", "custom_domain": true }],
    "kv_namespaces": [{ "binding": "CACHE", "id": "<prod id>" }],
    "env": {
        "preview": {
            // Worker "site-preview": no routes, and nothing bound to prod data
            "kv_namespaces": [{ "binding": "CACHE", "id": "<preview id>" }],
            "previews": {
                "kv_namespaces": [{ "binding": "CACHE", "id": "<preview id>" }]
            }
        }
    }
}
```

Point every binding in `env.preview` and its `previews` block at separate
resources. That keeps preview code off prod data, but it does not narrow a
token: Cloudflare grants KV and D1 for the whole account (R2 can be granted
per bucket). Deploy tokens get no D1 at all for that reason (see [D1](#d1)).

The token is scoped by the Worker's id, so `<name>-preview` has to exist
before the first apply: create it once with your own login
(`wrangler deploy --env preview`), then apply. That stays a Wrangler command
while the repo has a wrangler config: `cf deploy` refuses such a project until
`cf migrate` has converted it. A Worker the dashboard shows
with only Previews and no deployed script does not count: the scripts list
the plan reads leaves it out. Pin `account_id` in the wrangler config to the
account voidflow manages, so that deploy (which otherwise uses your login's
account) lands there; a plan warns when the two differ.

### Your own login

A few commands here run by hand with your own login rather than a voidflow
token. With `cf`, keep one named profile per Cloudflare account and bind it to
the repo, so a command cannot land in whichever account you used last:

```sh
cf auth create <name>      # sign in once per account
cf auth activate <name>    # in the repo: use that profile from here down
```

`cf auth whoami` shows which one a directory uses. These profiles do not
replace the admin token below, and `CLOUDFLARE_API_TOKEN` beats all of them.

### First preview

The plan reads the wrangler config from the default branch, so until the
`env.preview` block is merged, `{ env: 'preview', zones: [] }` resolves to the
top level, which is the **prod** Worker. The plan warns when the checkout's
file resolves differently, but a token minted then is scoped to prod. The
pull request that adds the preview job cannot pass its own preview CI, since
nothing it needs exists yet. Set it up in this order:

1. Add the `env.preview` block (and its `previews` block) to the wrangler
   config. Either merge it on its own first, or keep it on the branch and pass
   `--local-wrangler preview` in steps 3 and 4.
2. Create the preview Worker once with your own login:
   `wrangler deploy --env preview`. It has to be a deployed script; Previews
   alone do not count.
3. `voidflow plan tokens` (with `--local-wrangler preview` if the block is not merged
   yet). Check that `preview` shows Worker `<name>-preview`, not the prod
   Worker.
4. `voidflow apply tokens` (with the same flag). This mints the token and sets
   `CLOUDFLARE_API_TOKEN` in the `preview` environment.
5. Re-run the preview job on the pull request.

`--local-wrangler <env>` reads that env's wrangler config from the checkout
the `voidflow.config.ts` sits in instead of the default branch, and the plan
says so on the env. Only the envs named (it repeats) read the checkout, so an
unmerged change to prod's block cannot reach prod's token. Once the block is
on the default branch, a plan without the flag shows no drift. (Setting
`worker: '<name>-preview'` and `zones: []` on the env also works until the
block merges; drop them afterwards.)

When the preview job fails, `cloudflare-preview` lists these pieces after
wrangler's error, and fails before wrangler when the token input is empty
(no `environment: preview` on the job, or no secret in that environment).

The token commands need an admin token, in the variable the section's
`adminTokenEnv` names (default `CF_TOKEN_ADMIN`): an account-owned token
(Manage Account > Account API Tokens) on the repo's account, with a short
expiry and an IP filter, and these on the account. A user-owned token with
the same account permissions works too, but an account-owned one keeps
working if its creator leaves the account and reaches only that account.
That fits when every env in the config uses the one account; a config whose
envs set `account` to other accounts needs a user-owned token with access to
each of them. The permissions, on each account:

- Account API Tokens Edit
- Workers Scripts Read, shown in the dashboard as Workers Metadata Read-Only
  (account-wide, or on every Worker the config scopes a token to)
- Zone Read
- D1 Read (optional): lets the plan print the `database_id` to pin for a D1
  binding without one (see [D1](#d1))

Give each Cloudflare account its own variable, so repos in different accounts
each use a token for their own. Cloudflare answers a list the token lacks the
permission for with an empty list, not an error, so a plan that sees no
Workers or no zones in an account says the token likely lacks that
permission. The token can mint deploy tokens, so it stays on a maintainer's
machine and never goes into CI. [fnox](https://github.com/jdx/fnox) can
supply it: voidflow's own [`fnox.toml`](fnox.toml) shows the shape, declaring
the secret with no value and a `cf-admin` provider backed by the macOS
Keychain. Store the value once with
`fnox set CF_TOKEN_ADMIN` (it prompts with hidden
input); to use another fnox provider (age, 1Password, `pass`...), redefine
`[providers.cf-admin]` in a gitignored `fnox.local.toml`. Run the verbs
behind `fnox proxy run`: voidflow sees a placeholder, and fnox puts the real
token into the `Authorization` header only on calls to
`api.cloudflare.com/client/v4` (the `[proxy]` table in `fnox.toml`), so the
token never reaches the `bun` process or its dependencies. The secret has
`env = false`, so the fnox shell hook doesn't export it into your shell
either. `voidflow init --kind site` writes a repo-owned sample `fnox.toml`;
[Keeping the admin token out of voidflow](docs/config.md#keeping-the-admin-token-out-of-voidflow)
covers it and a YubiKey (`fido2`) override.

Run the verbs inside the repo, with that variable set (or behind
`fnox proxy run --`):

```sh
vf="bunx @taraxvoid/voidflow@<version>"
$vf plan tokens               # read-only: diff the repo's tokens against the config
$vf check tokens              # exit 1 on drift or a token within 14 days of expiry
$vf check tokens --recorded   # no Cloudflare token: recorded expiry and secrets only (the pre-push hook)
$vf apply tokens              # create/update, rotate tokens due, set CLOUDFLARE_API_TOKEN per env
$vf apply tokens --rotate     # rotate its tokens now
$vf apply tokens --prune      # also delete `retire` tokens and a leftover repo-wide secret
$vf plan tokens --groups      # live names of the permission group ids the config uses
```

`apply` also records each token's expiry in the `VOIDFLOW_CF_TOKEN_EXPIRY`
repo variable, which the drift workflow reads without the admin token: a token
due to rotate (or an env with no record) opens its drift issue, and running
`apply tokens` here closes it on the next run. It also sets the
`CLOUDFLARE_ACCOUNT_ID` repo variable to the `prod` env's account, once
prod's secret is in place: the site
caller's deploy job passes it to wrangler and is skipped while it is unset
(a job-level `if` cannot read environment variables, so it is repo-wide).

The plan prints when each token was last used, so a CI deploy shows up there.
To prove a token's policies are enough before CI depends on them, run the
deploy with a throwaway token that has the same policies:

```sh
bunx @taraxvoid/voidflow@<version> try tokens prod -- bunx wrangler deploy
```

In a repo that deploys with `cf` (so has no wrangler config to read: set
`worker` and `zones` on the env), build first and deploy that output, so the
build does not run with the token:

```sh
bunx cf build
bunx @taraxvoid/voidflow@<version> try tokens prod -- bunx cf deploy --prebuilt
```

The real token can't be used locally (its value only exists in GitHub), and
a shell holding a wider credential would hide a missing grant. The command
gets the throwaway token as `CLOUDFLARE_API_TOKEN`, which both CLIs prefer to
a stored login (`wrangler login`, a `cf` profile). Every other Cloudflare
credential is removed from its environment: `CF_TOKEN_ADMIN`, the section's
`adminTokenEnv` variable, a global API key and its email (Wrangler would use
those over the token), `CF_API_TOKEN` and `CLOUDFLARE_AUTH_PROFILE`. The token
is deleted afterwards (it expires within the hour regardless).

A plan needs `gh` as well as the admin token: it reads the repo's wrangler
config and secret names. New values go straight from the API into `gh secret
set` and are never printed. A rotation creates the new token, sets the
secret, then deletes the old token, so a deploy in between still works. If
the secret can't be set, the new token is deleted again. A run that stops
partway can leave two tokens with one name, and nothing says which one GitHub
holds, so the next run rotates: a fresh token into the secret, then both old
ones deleted. Policy drift is fixed in place without changing the value.

Limits worth knowing:

- Per-Worker grants apply only to Workers that exist. A Worker's first deploy
  needs an admin token; the tool refuses to plan for a Worker it cannot find.
- Custom Domains do not support per-Worker roles yet. If a deploy fails on the
  domain with only the zone grant, add `fallback: { reason, since }` to that
  env. Its token then also gets account-wide Workers Scripts Write, every plan
  prints it, and `apply` sets the variable `CF_TOKEN_FALLBACK` next to the
  secret. Pass that to the deploy action so every deploy warns:

  ```yaml
  - uses: taraxvoid/voidflow/actions/cloudflare-deploy@<sha> # <version>
    with:
      env: prod
      cloudflare-api-token: ${{ secrets.CLOUDFLARE_API_TOKEN }}
      token-fallback: ${{ vars.CF_TOKEN_FALLBACK }}
  ```

To move a repo onto voidflow tokens, list its pre-voidflow token names under
`retire`, run `voidflow apply tokens`, deploy, then
`voidflow apply tokens --prune` to delete the old ones.

## The `voidflow` bin

The package's `voidflow` bin runs `init` and the verbs from a pinned release,
under Bun or Node 24+ (`bunx` or `npx`); the package ships it built to
`dist/`. In this repo, `bun scripts/cli.ts` runs the same entry point from the
checkout. The config file stays TypeScript under either runtime. Node 24 loads
it by stripping types, which covers erasable syntax only: type annotations,
`type` / `interface`, `as` and `satisfies`, but no `enum`, `namespace` or
constructor parameter properties. Write it as plain data plus types.

If you run a canary (`@next`) with an npm release-age cooldown set, add
`min-release-age-exclude[]=voidflow` and `min-release-age-exclude[]=@taraxvoid/*`
to your `.npmrc`, or `@next` resolves to an older release. `npx` ignores the
exclusion in current npm releases, and npm before 11.17 does not know it, so
run `npx --min-release-age=0 @taraxvoid/voidflow@next ...` instead (this also
lifts the cooldown for that run's dependencies). See
[Trying a canary release](docs/init.md#trying-a-canary-release).
