# Tyr documentation

User-facing documentation for Tyr, written for [Mintlify](https://mintlify.com).
`docs.json` holds the site configuration and navigation; every page is an
`.mdx` file whose path (without the extension) is listed there.

## Preview locally

```bash
npm i -g mint      # Mintlify CLI
cd docs
mint dev           # http://localhost:3000
```

`mint broken-links` checks internal links.

## Layout

| Folder | Contents |
| --- | --- |
| `getting-started/` | Introduction, quickstart, installation, core concepts |
| `guides/` | Task-oriented pages: Claude Code, watching, checks, review, reports, notifications, team setup |
| `configuration/` | Settings, `tyr.json`, ignore patterns, environment variables |
| `cli/` | One page per command |
| `reference/` | `.tyr/` layout, event kinds, diff-review rules, supported tools, troubleshooting |

## Publish

The site is not published yet. Deploying needs a Mintlify account with its
GitHub App installed on this repository, so a maintainer has to do it once:

1. Sign in at [dashboard.mintlify.com](https://dashboard.mintlify.com) and
   connect the `AyaanMKhan/Tyr` repository, branch `main`.
2. Turn on the monorepo option and set the docs path to `docs`, where
   `docs.json` is.
3. Optional: add a custom domain in the dashboard and create the DNS record
   it shows.

After that, every push to `main` deploys. Then point `homepage` in
`package.json` and the links in the root `README.md` at the site.

## Writing conventions

- Lead with what the reader gets, then how. Short sentences, second person.
- Every command, flag, default and file path must match the code. When behavior
  changes, update the page in the same commit.
- Features that are not built yet are marked with a `<Note>` saying so; never
  document planned behavior as if it works.
- MDX treats `{`, `}` and `<` as syntax: keep JSON, placeholders like
  `<prompt>` and shell snippets inside backticks or code blocks.
