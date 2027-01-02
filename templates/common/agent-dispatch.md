---
description: >-
  Hands an issue labeled ready-for-agent to crow on the Copilot engine
  (rookery agent dispatch). The rules live in rookery's shared component;
  what each gate guards: https://github.com/taraxvoid/rookery/blob/6a6e0705bf9747c464dc8cbfa55fb1b8d7d40faa/docs/agent-dispatch.md
on:
  label_command:
    name: ready-for-agent
    events: [issues]
  # Only issues written by someone with a stake in the repo are dispatched,
  # whoever adds the label.
  skip-author-associations:
    issues: [contributor, first_time_contributor, first_timer, mannequin, none]
  status-comment: true
  # Default, spelled out: only these roles can trigger it by labeling.
  roles: [admin, maintainer, write]

# Label events only: label_command also adds a workflow_dispatch trigger,
# which would skip the author check above. no-agents wins over
# ready-for-agent.
if: "github.event_name == 'issues' && !contains(github.event.issue.labels.*.name, 'no-agents')"

permissions:
  contents: read
  issues: read
  pull-requests: read

imports:
  - taraxvoid/rookery/.github/workflows/shared/agent-dispatch.md@6a6e0705bf9747c464dc8cbfa55fb1b8d7d40faa # v0.7.0

engine:
  id: copilot
  # Why this model: https://github.com/taraxvoid/rookery/blob/6a6e0705bf9747c464dc8cbfa55fb1b8d7d40faa/docs/agent-dispatch.md#wiring-a-repo-in
  model: claude-sonnet-5.5

concurrency:
  group: agent-dispatch-${{ github.event.issue.number }}
  cancel-in-progress: false

timeout-minutes: 30
strict: true
max-ai-credits: 200
max-daily-ai-credits: 600

safe-outputs:
  # The flock's App, named as in its flock.toml: the client ID is a
  # variable (it isn't secret), the private key a secret.
  # https://github.com/taraxvoid/rookery/blob/6a6e0705bf9747c464dc8cbfa55fb1b8d7d40faa/docs/agent-dispatch.md#the-flocks-github-app
  # Until both exist, writes fall back to GITHUB_TOKEN and the PR won't
  # trigger CI.
  github-app:
    client-id: ${{ vars.AVIARY_BOT_CLIENT_ID }}
    private-key: ${{ secrets.AVIARY_BOT_APP_PRIVATE_KEY }}
    ignore-if-missing: true
---

Work the triggering issue as the imported instructions describe.
