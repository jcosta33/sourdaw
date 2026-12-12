---
type: adr
id: 0070
title: Registered-port fills live in a ports contract folder that only the composition root imports
status: accepted
date: 2026-12-10
owner: The Sourdaw team
sources:
    - .agents/decisions/0065-cross-module-dependencies-are-registered-ports.md
    - .agents/decisions/0006-contract-folder-barrels-no-module-root-index.md
    - docs/architecture/03-typescript-module.md
    - .dependency-cruiser.cjs
---

# 0070 - Registered-port fills live in a ports contract folder that only the composition root imports

## Context

ADR 0065 says only the composition root under `src/app/` fills a registered port. Nothing enforced
it. The fills were exported from `useCases/index.ts` beside the operations every module may call,
so a module could import a fill through that barrel and replace a collaborator the composition
root had registered, and the module-boundary check stayed green (#7961). Dependency-cruiser sees
files, not exported names, so no rule could tell a fill from an operation in the same barrel
without a hand-kept list of names.

## Decision

A module's registered-port fills live in its `ports/` contract folder,
`src/modules/<Module>/ports/`, and `ports/index.ts` re-exports that folder only. A file there
defines one registered port in the ADR 0065 shape: the port's module-private slot, its fill, and its
reader, or a fill that stores the implementation in a slot another file of the same module owns.
Being in `ports/` is what makes an export a fill, so no list of names is kept.

- Only `src/app/` and test helpers (`__tests__/`, `testing/`) may import a ports barrel. The
  dependency-cruiser rule `ports-barrel-composition-root-only` and its type-only twin enforce it.
- `contract-barrel-scope` keeps every barrel to its own folder, so `useCases/index.ts` cannot
  re-export a fill from `ports/` directly. The static re-export guard in
  `scripts/check-dependency-boundaries.mjs` (`no-port-reexports-outside-ports`) refuses a re-export
  of a `ports/` file from any module file outside that folder except test helpers, and
  `not-to-test-helper` keeps production code from importing a test helper, so no carrier can
  re-export a fill onto another barrel either. A file that hands a fill on as a value
  (`export const relay = fill`, or a wrapper that calls it) imports the `ports/` file as a reader
  does, so no edge or export syntax tells the two apart; review holds that line.
- Code inside the module reads a port through a relative import of the `ports/` file, as it does
  for any of its own files.
- A port that foreign modules read keeps its fill in `ports/` and exposes its reader through a
  `useCases/` function that calls it, never a re-export.
- A port object whose fill is a method (`configure`, `setProvider`) keeps that method and moves to
  `ports/` whole, so the composition root's call does not change.
- `ports/` sits in the application layer beside `useCases/`. The rules that keep models, events,
  services, validators, transformers, repositories, engine, worklets and workers away from
  `useCases/` keep them away from `ports/` too, and leaf components may import neither. A `ports/`
  file never imports `repositories/` (`usecases-only-write-boundary-to-repositories`): I/O a fill
  starts goes through the module's own use cases, and a type a port shares with a repository lives
  in `models/`.
- Specs fill a port through the same fill, imported from the ports barrel or from the `ports/`
  file. A composition-root spec that isolates `src/app` may mock a ports barrel as it mocks any
  other barrel, and the barrel-mock gate keeps that mock complete.

These symbols that `src/app` calls are not registered ports and stay where they are:

- `setMasterGainValue` (AudioEngine): sets the master level at runtime; Transport calls it on
  every master-gain change.
- `setSidechainRoutes` (Routing): applies the project's sidechain routes to the live graph; it is
  an operation, not a dependency.
- `setEngineReady` (Levain stores): records that a device's engine is ready; it is store state.
- `registerLevainDevice` (Levain): registers a live device instance; instances come and go at
  runtime.
- `setFermenterTelemetry` (Fermenter stores): publishes meter telemetry; it is store state.
- `setYeastProcessorParam` (Yeast): writes one processor parameter; it is an operation.
- `registerMidiTransforms` (Command stores): adds generators to a registry that accumulates
  entries rather than holding one collaborator.
- `registerProductionCommandHandlers` (Command): registers handler maps and restores the undo
  session; command routing (`executeAppAction`) governs it, not ADR 0065.
- `registerCrdtStorageRuntime` (CrdtDocument): wires the storage backend whose port is runtime state
  that buffers writes until a backend exists, which ADR 0065 already keeps outside its rules.

## Consequence

A non-test static import of a ports barrel from outside `src/app` fails the boundary check, naming the
importer and the barrel. An import whose specifier is computed at run time (a template `import()` or
`import.meta.glob`) leaves no edge for this or any other boundary rule, so review holds it. Another module cannot reach a `ports/` file except through that barrel
(`cross-module-index-only`), and no other module file may re-export one. Code inside the module may
still import its own `ports/` file to read a port, and the edge does not show whether it reads,
fills or hands the fill on as a value, so a module refilling its own port or passing the fill to its
own barrel is held by review, not by a check. The fills
migrate module by module; until a module's fills have moved, they
remain on its `useCases/` or `stores/` barrel and the rule does not see them. A fill written in
`useCases/` instead of `ports/` is not caught mechanically, because telling a port slot from a
lazy cache or runtime state needs more than a file's shape; review holds that line, and
`import/no-mutable-exports` covers an exported slot.
