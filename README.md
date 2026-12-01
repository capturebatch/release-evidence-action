# CaptureBatch Release Evidence

A GitHub Action that starts a run of a [CaptureBatch](https://capturebatch.com) collection from your workflow. CaptureBatch screenshots the saved list of pages, compares the run with the previous one and reports how many pages changed. Run it before and after a deploy to get a before/after release evidence pack.

The action:

- starts a run of one collection, with an optional label such as `before release` or `after release`;
- waits for the run to finish (or returns straight away with `wait: false`);
- writes a job summary with total, succeeded, failed and changed pages, plus links to the run and the comparison;
- sets outputs you can use in later steps;
- can fail the step when pages changed, and can post or update one pull request comment.

## Set up

1. In the CaptureBatch account app, open the collection and copy its **Run hook** URL.
2. In your repository, go to **Settings → Secrets and variables → Actions** and add it as a secret named `CAPTUREBATCH_HOOK_URL`.

The hook URL works like a password for starting runs of that collection. Keep it in a secret. The action masks it and never prints it. If it leaks, regenerate the hook in the account app and update the secret.

## Examples

### Before and after a deploy job

```yaml
name: deploy

on:
  push:
    branches: [main]

jobs:
  before:
    runs-on: ubuntu-latest
    steps:
      - uses: capturebatch/release-evidence-action@v1.0.1
        with:
          hook-url: ${{ secrets.CAPTUREBATCH_HOOK_URL }}
          label: before release

  deploy:
    needs: before
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: ./deploy.sh

  after:
    needs: deploy
    runs-on: ubuntu-latest
    steps:
      - id: capture
        uses: capturebatch/release-evidence-action@v1.0.1
        with:
          hook-url: ${{ secrets.CAPTUREBATCH_HOOK_URL }}
          label: after release
      - run: echo "Changed pages ${{ steps.capture.outputs.changed }}"
```

If CaptureBatch answers that it is too soon for another run of the collection, the action waits once for the time it asks for, then retries.

### After a successful deployment

```yaml
name: release evidence

on:
  deployment_status:

jobs:
  capture:
    if: github.event.deployment_status.state == 'success'
    runs-on: ubuntu-latest
    steps:
      - uses: capturebatch/release-evidence-action@v1.0.1
        with:
          hook-url: ${{ secrets.CAPTUREBATCH_HOOK_URL }}
          label: after ${{ github.event.deployment.environment }} deploy
```

### Comment on pull requests

```yaml
permissions:
  pull-requests: write

steps:
  - uses: capturebatch/release-evidence-action@v1.0.1
    with:
      hook-url: ${{ secrets.CAPTUREBATCH_HOOK_URL }}
      label: preview
      comment-on-pr: true
```

The action keeps a single comment per pull request and updates it on each run. Outside pull request events it skips the comment with a warning.

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `hook-url` | yes | | Run hook URL of the collection. Pass it from a secret. |
| `label` | no | | Run label shown in CaptureBatch, up to 60 characters. |
| `wait` | no | `true` | Wait for the run to finish. |
| `timeout-minutes` | no | `20` | Maximum minutes to wait. On timeout the step fails; the run keeps going in CaptureBatch. |
| `fail-on-change` | no | `false` | Fail the step when any page changed compared with the previous run. |
| `comment-on-pr` | no | `false` | Post or update one pull request comment with the results. Needs `pull-requests: write`. |
| `github-token` | no | `${{ github.token }}` | Token used for the pull request comment. |

## Outputs

| Output | Description |
| --- | --- |
| `run-id` | CaptureBatch run ID. |
| `status` | Last known status: `queued`, `running` or `completed`. |
| `changed` | Number of pages that changed compared with the previous run. Empty if the run did not finish. |
| `run-url` | Link to the run in the account app. |
| `compare-url` | Link to the comparison and release evidence pack, when available. |

## Errors

- **Hook not found (404):** the secret is wrong, or the hook was regenerated or the collection deleted. Copy the current Run hook URL into the secret.
- **Not allowed (403):** the account cannot start runs right now. The message from CaptureBatch explains why.
- **Run already in progress (409):** the action follows the run that is already going.

## What it does not do

- It does not download screenshots or ZIP files in CI. Evidence packs are downloaded from the run or comparison page in the CaptureBatch account app.
- It does not change your collection. Edit pages and settings in the account app.

## Pricing

Captures from these runs count towards your CaptureBatch plan. See [capturebatch.com/pricing](https://capturebatch.com/pricing).

## Support

Email [hello@capturebatch.com](mailto:hello@capturebatch.com).

## License

[MIT](LICENSE)
