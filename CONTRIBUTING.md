# Contributing to Sourdaw

Sourdaw is early-stage software. Small, focused changes are easier to review and
less likely to make the DAW behave like a different DAW by accident.

## Contribution rules

- Keep each change focused and explain the user-visible behavior or invariant it
  changes.
- Preserve real-time audio safety, project integrity, deterministic undo, and
  existing module boundaries.
- Do not include credentials, private project files, or other local-only material
  in a contribution. Keep untracked local build output, such as `dist/` and
  packaged desktop installers, out of commits.
- Commit generated artifacts that the repository tracks when your change affects
  them (for example, the WASM packages under `public/wasm/`). See the
  [generation rules](./.agents/skills/delivery-orchestration/references/delivery-checks.md#generated-artifacts-before-publication).
- Update public documentation when a supported behavior or limitation changes.

## Checks

Pull request CI owns checking. Push the branch and let the exact-head required `Health gates` run
decide the result; Nightly owns the complete unit suite, end-to-end train and coverage. Do not run
local test, lint, typecheck, format, build, preflight or resource-guard checks. Include the CI
result in the pull request evidence and describe known limitations plainly.

There is no generic `pnpm test` script. Required CI selects its scope from the changed paths.

## Pull requests

Create a focused branch and open a focused GitHub pull request. Complete the
[pull request template](./.github/pull_request_template.md), link the relevant
issue when one exists, and include the CI result (and any optional human
verification). Describe known limitations plainly.

For security issues, use the process in [SECURITY.md](./SECURITY.md), not a public
issue.
