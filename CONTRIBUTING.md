# Contributing

## This repository is public

Everything here is public: the files, every commit message, branch name, pull request title and body, and the
whole history. Write for an outside reader.

- **No internal references.** Leave out issue-tracker ids and links, private repository names, customer or demo
  organization names, staff names, internal hosts and environments, cloud account ids, resource names and secret
  paths, and backend-only setting names. Describe the behaviour instead: "a self-hosted Bonez server whose sign-in
  uses a different Auth0 tenant", not the name of one of ours.
- **No secrets, real or fake-looking.** Test fixtures build token-shaped strings at run time (see
  `tests/session_sync.test.mjs`). A credential that reaches a commit must be rotated: removing it from the tree, or
  even from history, does not take it back.
- **Public OAuth client ids are not secrets** and may appear (`qFX0bzskdcDBhbJaBBwGoiLN5yWkBrMm` is the public
  Bonez CLI client).

CI enforces this in `.github/workflows/public-hygiene.yml`:

- `scripts/check-public-hygiene.mjs` checks every tracked file, the pull request's title and body, and the
  messages of its commits against a deny-list. Run it locally with `node scripts/check-public-hygiene.mjs`.
- gitleaks (`.gitleaks.toml`) scans the tree and the pull request's commits for secrets.

A hit that has to stay, because removing it would change behaviour, goes in `.public-hygiene-allow`, one line per
file, with the reason. Keep that list short.

## Development

See [Development](README.md#development) in the README for the tests and gates.

## Publishing @bonez/opencode

The OpenCode 2 plugin is the npm package `@bonez/opencode`, built from `opencode/`, `bin/`, `skills/` and `commands/`
of this repository. `.github/workflows/npm-publish.yml` publishes it when a release tag `v<version>` is pushed, where
`<version>` is the one `version` in the root `package.json`. The tag must name it, and CI checks with
`npm pack --dry-run` (`scripts/check-opencode-package.mjs`) that the package holds only the intended files.

The workflow does nothing until a person sets it up once:

1. **Create the npm organization** `bonez` on npmjs.com (the package is scoped, `@bonez/opencode`) and add the people
   who may publish.
2. **Create an npm access token** that can publish to that organization (a granular token limited to
   `@bonez/opencode`, with publish rights) and store it as the repository secret `NPM_TOKEN`
   (Settings, Secrets and variables, Actions, Secrets).
3. **Turn the workflow on** by creating the repository variable `NPM_PUBLISH` with the value `true`
   (Settings, Secrets and variables, Actions, Variables). Delete it, or set it to anything else, to turn it off again.

The workflow publishes with `npm publish --provenance --access public` and `id-token: write`, so the package page on
npm shows the commit and the workflow run it came from. A version that is already on npm is skipped, so a tag can be
re-pushed safely. To release: bump the version where the build stamps it, merge, tag the commit `v<version>` and push the tag.
