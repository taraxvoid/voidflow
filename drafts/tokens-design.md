# Draft: tokens design copy (README bullet + CONTRIBUTING design section)

Status: draft v1, for #495. Once settled, this moves into README.md and
CONTRIBUTING.md on its own branch and PR. The 6964 comment links the
CONTRIBUTING section at a tag, so post the comment after a release that
includes this, and bump the link's tag to that release.

---

## README: new bullet under "What you get"

Goes after the "Cloudflare Workers deploys" bullet:

```markdown
- **Scoped Cloudflare deploy tokens as code**: one token per env, scoped to
  its Worker and zones, rotated every 90 days and written straight into the
  GitHub environment secret, with no state file holding the value
  ([design](CONTRIBUTING.md#cloudflare-deploy-tokens-as-code))
```

## CONTRIBUTING: new opening for "Cloudflare deploy tokens as code"

Replaces the first paragraph. The current scoping details move under a
"### Scope" heading right after it.

```markdown
## Cloudflare deploy tokens as code

`voidflow plan|check|apply tokens` keeps each repo's Cloudflare deploy tokens
in line with its `voidflow.config.ts`, without a state file to protect:

- **Cloudflare's token list is the record.** Each token is named
  `voidflow:<owner/repo>:<env>`, so a plan finds a repo's tokens by name and
  compares their policies and expiry with what the config and the wrangler
  config ask for.
- **No secret state.** A token's value exists in two places only: Cloudflare,
  and the GitHub secret `apply` pipes it into with `gh secret set`. It is
  never printed or written to disk. The one thing voidflow records is the
  repo variable `VOIDFLOW_CF_TOKEN_EXPIRY`, a JSON map of env to expiry date,
  so a check without the admin token (the drift workflow) can warn before a
  token is due to rotate. It holds no token values.
- **Make-before-break rotation.** `apply` creates the new token, sets the
  secret, then deletes the old one, so a deploy in between still has a
  working token. It doesn't use Cloudflare's roll endpoint, which invalidates
  the old value at once. A run that stops partway leaves a duplicate, and the
  next plan rotates it away.
- **The admin token stays local.** Minting tokens takes a user-owned admin
  token, which never runs in CI. Behind `fnox proxy run` it doesn't reach
  the voidflow process either: fnox adds it to the `Authorization` header of
  Cloudflare API calls only (see
  [Keeping the admin token out of voidflow](docs/config.md#keeping-the-admin-token-out-of-voidflow)).
- **Scoped as narrowly as Cloudflare allows.** Every token gets the Workers
  Editor role on its one Worker, plus Workers Routes Write on the zones of
  that Worker's routes. D1 is opt-in (`d1: true`), and Cloudflare grants it
  account-wide, since it has no per-database scope. voidflow grants no KV or
  R2 of its own: KV has no per-namespace scope, and per-bucket R2 grants
  aren't supported yet. A Custom Domain that the zone grant can't cover gets
  account-wide Workers Scripts Write, recorded as a `fallback` and reported
  on every plan.
- **Try before you trust.** `voidflow try tokens <env> -- <command>` runs a
  command with a throwaway token scoped like that env's, then deletes it.

### Scope

(The existing paragraphs, from "Each token is owned by its env's account..."
on, unchanged.)
```

## Notes

- "No secret state" rather than "no state": the expiry variable is state,
  just not secret. That's the clarification.
- The `try tokens` bullet replaces the `--try` wording in the comment draft.
  `--try` is only a legacy flag that points you to `try tokens`.
- Left out: the hand-copied `WORKER_EDITOR` permission group IDs. That's an
  honest cost, but it belongs in the blog post, not in docs aimed at users.
