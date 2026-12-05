# getWCAG accessibility check

Checks your pages for WCAG issues on every pull request and comments with what changed. It only fails on **new** issues, so existing ones never block your team.

## Setup

1. In getWCAG, open your project, go to **Settings > CI** and create a CI key.
2. In GitHub, add it as a repository secret named `GETWCAG_API_KEY`.
3. Add a workflow.

### Your app runs in CI (most teams)

```yaml
name: Accessibility
on:
  pull_request:
  push:
    branches: [main]

concurrency:
  group: getwcag-${{ github.ref }}
  cancel-in-progress: true

permissions:
  contents: read
  pull-requests: write

jobs:
  getwcag:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci && npm run build
      - uses: GetWCAG-App/scan-action@v1
        with:
          api-key: ${{ secrets.GETWCAG_API_KEY }}
          start: npm start
          wait-for: http://localhost:3000
          pages: |
            /
            /pricing
            /signup
```

### You have a staging or preview URL

```yaml
      - uses: GetWCAG-App/scan-action@v1
        with:
          api-key: ${{ secrets.GETWCAG_API_KEY }}
          url: https://staging.example.com
          pages: /, /pricing, /signup
```

For Vercel previews, run on `deployment_status` and pass the preview URL and the bypass secret:

```yaml
on: deployment_status
jobs:
  getwcag:
    if: github.event.deployment_status.state == 'success'
    runs-on: ubuntu-latest
    permissions:
      pull-requests: write
    steps:
      - uses: GetWCAG-App/scan-action@v1
        with:
          api-key: ${{ secrets.GETWCAG_API_KEY }}
          url: ${{ github.event.deployment_status.environment_url }}
          headers: |
            x-vercel-protection-bypass: ${{ secrets.VERCEL_AUTOMATION_BYPASS_SECRET }}
```

## How it works

- Pages are scanned on your CI machine with the same rules as getWCAG. Your site is never fetched by getWCAG's servers.
- Only the issue list is sent to getWCAG (rule, impact, a short HTML snippet). No page content, cookies or screenshots.
- Runs on your default branch become the **baseline**. Pull requests are compared with it, page by page.
- The first run has no baseline, so it only reports what it found. Merge to main once and comparisons start.
- Re-running the same commit reuses the result and doesn't use another check from your plan.

## Inputs

| Input | Default | What it does |
| --- | --- | --- |
| `api-key` | | Project CI key. Required. |
| `pages` | `/` | Paths to check, one per line or comma separated. |
| `url` | | Base URL to scan. Leave empty to scan your app on this machine. |
| `start` | | Command that starts your app, like `npm start`. |
| `wait-for` | `http://localhost:3000` | URL to wait for before scanning. Can be a page, like `http://localhost:3000/en`. When `url` is empty, `pages` are checked on this address's origin. |
| `wait-timeout` | `120` | Seconds to wait for the app. |
| `fail-on` | `serious` | Fail on new issues at this level or worse: `critical`, `serious`, `moderate`, `minor` or `none`. |
| `headers` | | Extra headers, one `Name: value` per line. Only sent to your site, never to third parties. |
| `comment` | `true` | Comment on the pull request. Needs `pull-requests: write`. |
| `fail-on-error` | `false` | Fail when getWCAG can't be reached. By default it only warns. |

## Outputs

`result` (`passed`, `failed`, `skipped`, `error`), `run-id`, `new-issues`, `fixed-issues`.

## Limits

Each plan includes a number of CI checks per month and pages per check. When you run out, the check is skipped with a warning. It never fails your build.

## Releasing (getWCAG team)

`src/issueFingerprint.js` must match the scanner's `issueFingerprint.js` exactly. Pass the path to the scanner's copy:

```
npm run check-sync -- <path to the scanner's issueFingerprint.js>
npm test
```
