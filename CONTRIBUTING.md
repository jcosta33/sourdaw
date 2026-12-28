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

Run only checks that can fail because of the files you changed. Examples:

- Markdown or other formatting: `pnpm format <changed-files>`
- A focused test: `pnpm guard --profile focused -- pnpm test:run <file-or-narrow-directory>`
- E2E code: the nightly owns the E2E suite.
- Rust code: `pnpm guard --profile focused -- pnpm cargo:test --package <crate> <filter>` and
  `pnpm cargo:fmt --package <crate>`

There is no generic `pnpm test` script. A broad check is not a substitute for
choosing the checks affected by the change.

## Pull requests

Create a focused branch and open a focused GitHub pull request. Complete the
[pull request template](./.github/pull_request_template.md), link the relevant
issue when one exists, and include evidence from the affected checks. Describe
known limitations plainly.

For security issues, use the process in [SECURITY.md](./SECURITY.md), not a public
issue.
