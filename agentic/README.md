# voidflow agentic

Experimental. A [gh-aw](https://github.github.com/gh-aw/) package of agentic
workflows for voidflow repos.

- **deps-review** (deprecated, removed in the next major:
  [moving off it](../docs/agentic.md#moving-off-deps-review)) judges Renovate and Dependabot PRs beyond "CI passed": it
  reads the release notes against what your code uses and labels the PR
  `low-risk` or `needs-you`. It never approves, merges or pushes.

Install it pinned to a release, then compile in your repo:

```sh
gh extension install github/gh-aw --pin v1.2.2
gh aw add taraxvoid/voidflow/agentic@vX.Y.Z
gh aw compile
```

Secrets, the gate job and the staged rollout are in
[docs/agentic.md](../docs/agentic.md).
