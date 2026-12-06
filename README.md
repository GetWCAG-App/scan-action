# GetWCAG accessibility check

Full documentation: [getwcag.com/en/docs/ci](https://getwcag.com/en/docs/ci).

> **Beta.** CI checks are new, and limits and features may still change. Share feedback or ideas at [info@getwcag.com](mailto:info@getwcag.com?subject=CI%20checks%20feedback).

Checks your pages for WCAG issues on every pull request and comments with what changed. It only fails on **new** issues, serious or worse by default, so existing ones never block your team.

This is the pull request part of [GetWCAG](https://getwcag.com), and it needs a GetWCAG project. It stops new issues before they're merged. Scans of your whole live site, monitoring, manual testing, issue tracking and compliance reports stay in your GetWCAG project, where every CI run is listed too.

## Setup

1. In GetWCAG, open your project, go to **CI checks** and create a CI key.
2. In GitHub, add it as a repository secret named `GETWCAG_API_KEY`.
3. Add a workflow.

### Your app runs in CI (most teams)

```yaml
name: Accessibility
on:
  pull_request:
  push:
    branches: [main]
  workflow_dispatch: # lets you run it by hand from the Actions tab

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
          # Pages are found automatically. Optional: always check these too
          # pages: /checkout, /signup
```

That's all: the action finds your pages itself. See [How pages are chosen](#how-pages-are-chosen).

### You have a staging or preview URL

```yaml
      - uses: GetWCAG-App/scan-action@v1
        with:
          api-key: ${{ secrets.GETWCAG_API_KEY }}
          url: https://staging.example.com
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

## How pages are chosen

You don't need to list your pages. On the copy of your site running in CI, the action:

1. **Finds your pages** in your sitemap (`sitemap.xml`, the ones `robots.txt` names, WordPress sitemaps, gzipped sitemaps). Without one, it follows links from your home page, two levels deep. For apps that build their pages with JavaScript, it reads the links a real browser sees.
2. **Groups them by kind of page.** `/product/oak-chair` and `/product/sofa` use the same template, so checking a couple of them finds the same problems as checking all of them. Top-level pages like `/pricing` are each their own kind.
3. **Checks a few of each kind**, two by default, starting with your home page and the kinds with the most pages, up to your plan's pages per check. The same pages are picked every time, so pull requests are always compared on the same pages.

It only makes plain page requests to your own site. It never follows links that sign out, delete or unsubscribe, and skips files like PDFs and images. When most pages have a language prefix (`/en`, `/sv`), it checks the main language only.

Leave out elements you can't change, like a third-party cookie banner or chat widget, with `ignore: "#cookie-banner, .chat-widget"`. The pull request comment lists what was ignored.

Pin the pages that matter most with `pages`: they're always checked first. Leave pages out with `exclude`, or set `discover: false` to check only the pages you list.

People without access to the repository can do the same in GetWCAG: open the project's **CI checks** tab, then **Settings**, and fill in **Always check** and **Never check**. Those lists apply on the next run, together with `pages` and `exclude` in the workflow. A page on either never list is never checked, and the pull request comment says when lists from GetWCAG were used.

Pages behind a login can't be found this way. You can pass headers, like a token for a preview environment. An npm package for Playwright, to check signed-in pages from your end-to-end tests, is coming next.

## How it works

- Pages are checked on your CI machine with the same rules as GetWCAG. GetWCAG's servers never visit your site.
- Runs on your default branch (`main`, `master` or whatever your repository uses) become the **baseline**. Pull requests are compared with it, page by page. To use another branch, like `release`, change it in the project's **CI checks** tab. A run only becomes the baseline when most of its pages could be checked, so a broken build never does.
- The first run has no baseline, so it only reports what it found. Comparisons start once your baseline branch has been checked: after the next merge, or straight away by running the workflow by hand (see below).
- Re-running a job checks the commit again and doesn't use another check from your plan.
- Project admins can reset the baseline, or pick an earlier run on the baseline branch, in the project's **CI checks** tab.

## Setting the baseline without a merge

With `workflow_dispatch` in the workflow, open **Actions → Accessibility → Run workflow**, pick your baseline branch and run it. That run becomes the baseline. GitHub only shows the button when the workflow on your default branch includes `workflow_dispatch`.

Running it by hand on any other branch only reports what it found. It never becomes the baseline, so a feature branch can't hide its own issues.

### Optional: refresh the baseline on a schedule

A safety net: if a run on your baseline branch failed or was skipped, the next scheduled run sets the baseline. Add a schedule next to the other triggers:

```yaml
on:
  # ...
  schedule:
    - cron: "0 6 * * 1" # every Monday at 06:00 UTC
```

GitHub always runs schedules on your default branch, so this only refreshes the baseline when that's also your baseline branch. If that commit was already checked, the run reuses the result and doesn't use another check from your plan.

## Data and privacy

**What's sent to GetWCAG**: the repository, branch, commit and pull request number, and the pull request's title or the commit message's first line, to label the run. For each page: its path, and for each failing accessibility rule a short snippet of the failing elements (at most 300 characters each), their CSS selectors and axe's explanation. GetWCAG uses these to decide which issues are the same as before and stores the results.

**Removed on your CI machine before anything is sent:**

- Input values, query strings and fragments in links, `data-*` attributes, CSRF fields and anything named like a token, key, session or password.
- Emails, long numbers (card, phone and account numbers), JWTs and other long tokens, wherever they appear.
- With `hide-text: true`, all page text and free-text attributes like `title` and `aria-label`.

GetWCAG cleans the data again when it arrives, so nothing slips through from an older version of this action.

**Never sent:** screenshots, full pages, cookies, storage, network traffic, environment variables or secrets.

**Where it's stored and for how long:** encrypted in GetWCAG's cloud database, visible only to members of your project. Results are deleted automatically after 90 days, or sooner if a project admin chooses 7, 30 or 60 days in the CI checks tab. The current baseline is kept until it's replaced. Pull request comments show the same cleaned snippets: on a public repository, anyone can read them.

Changing `hide-text` changes what issues are matched on, so reset the baseline after you turn it on or off.

## Inputs

| Input | Default | What it does |
| --- | --- | --- |
| `api-key` | | Project CI key. Required. |
| `pages` | | Pages always checked, one per line or comma separated, like `/checkout, /signup`. |
| `discover` | `true` | Find the other pages automatically. `false`: check only `pages` (or `/` if empty). |
| `exclude` | | Paths never to check, like `/admin, /preview/*`. |
| `per-template` | `2` | How many pages of each kind to check, 1 to 10. |
| `ignore` | | Elements never to check, as CSS selectors, like `#cookie-banner, .chat-widget`. For third-party code you can't change. Everything inside them is skipped too. |
| `hide-text` | `false` | Leave all page text out of what's sent and shown, for pages with personal data. |
| `url` | | Base URL to scan. Leave empty to scan your app on this machine. |
| `start` | | Command that starts your app, like `npm start`. |
| `wait-for` | `http://localhost:3000` | URL to wait for before scanning. Can be a page, like `http://localhost:3000/en`. When `url` is empty, `pages` are checked on this address's origin. |
| `wait-timeout` | `120` | Seconds to wait for the app. |
| `fail-on` | `serious` | Fail on new issues at this level or worse: `critical`, `serious`, `moderate`, `minor` or `none`. |
| `headers` | | Extra headers, one `Name: value` per line. Only sent to your site, never to third parties. |
| `comment` | `true` | Comment on the pull request. Needs `pull-requests: write`. |
| `fail-on-error` | `false` | Fail when GetWCAG can't be reached. By default it only warns. |
| `github-token` | `github.token` | Token for the pull request comment. |

## Outputs

`result` (`passed`, `failed`, `skipped`, `error`), `run-id`, `new-issues`, `fixed-issues`.

## Limits

Each plan includes a number of CI checks per month and pages per check. When you run out, the check is skipped with a warning. It never fails your build.

## Releasing

See [RELEASING.md](RELEASING.md).

## License

Source-available: you can read and run this action with your GetWCAG account. See [LICENSE](LICENSE).
