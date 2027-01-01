---
name: architecture
description: >-
    Author module code against Sourdaw's DDD boundaries: contract barrels, stores as
    public read contracts, UI → business → IO flow, module tiers, and composition
    shells. ALWAYS apply when creating a module, placing code in a layer, adding a
    cross-module import or contract-barrel export, adding a module-to-module
    dependency, or designing presentation access to other domains. Skip state
    classification and choosing a value's owner (state-and-write-paths), document
    write mechanics (crdt-collaboration), violation remediation
    (architecture-violations), pure styling, and single-file renames inside one
    folder.
---

## Purpose

A leaked boundary — presentation importing a foreign repository, a use case importing presentation code, a model climbing into the engine — surfaces months later as cascading rewrites and RT-unsafe paths.

Keep high-frequency runtime telemetry separate from authoritative or editable state. Local presentation subscribers need a genuinely read-only surface containing only the telemetry they consume; do not project it by subscribing to a mixed store.

When adding or moving files, review direct file growth in each affected folder. Keep files
together when they share a responsibility and dependency direction. Split by ownership when
the responsibilities differ. Avoid artificial subfolders and changes to existing code solely
to reduce counts.

## Core rules

### 1. Cross-module imports only through contract-folder barrels

A module exposes only these surfaces, and only the ones it needs, each imported as `#/modules/<Module>/<barrel>` (the views barrel as `#/modules/<Module>/presentations/views`):

- the module's `useCases` barrel — operations (functions/constants only; no type re-exports)
- the module's `stores` barrel — **read** contract for domain/UI working state
- the module's `events` barrel — typed cross-module payloads
- the module's presentation `views` barrel — composable view entry points
- the module's `ports` barrel — registered-port fills, importable only from the app composition root and test helpers (`ports-barrel-composition-root-only`). A new fill goes in `ports`, never `useCases`; a reader foreign modules need goes through a `useCases` function that calls it, never a re-export (`no-port-reexports-outside-ports`).

There is **no** module-root index file; the architecture checker rejects one even when empty. Deep imports into private folders (models, repositories, handlers, engine, …) are forbidden, including from tests and shared/app/route code. Import a foreign module only through its barrel, never from the defining file of an operation or a model.

**Enforced by:** `cross-module-index-only`, `contract-barrel-scope`, `no-models-repos-transformers-in-index`, and the test-inclusive cruise.

**Why:** the barrel is the curated public surface. A deep import freezes private layout and lets model changes cascade across modules.

### 2. Same module uses relative imports — never own barrels

Inside a module, import relatively (a sibling store or use case from its defining file). Never import your own module's barrels (`no-internal-barrel-import`).

**Why:** barrels serve external consumers; intra-module barrel use creates cycles.

### 3. Stores are a public read contract; writes stay with the owner

Foreign modules read a store by subscribing with the shared `useStore` hook or a selector. They never call `store.set` on a foreign store (Oxlint `sourdaw/no-foreign-store-write`, **error**); mutations go through the owning module's use cases or `executeAppAction` (exported from the Command module's `useCases` barrel). The owner itself writes a CRDT-backed store only from its handler or use case while an action's transaction is open — canonical rule in `state-and-write-paths` rule 3. A dispatch a person triggered goes through `executeUserAppAction` from the same barrel (canonical: `ui-patterns` rule 8). Leaf components must not import a business store **directly** (**error** `components-no-business-store-access`).

The scoped Oxlint rule catches named foreign store instances and their local const aliases calling `set` or `update`. It does not prove that an exported function, callback, or wrapper preserves ownership. Review those paths and use narrow owner operations without introducing heavier barrel cycles.

Repository state projections connect explicitly in lifecycle initialization, own an idempotent subscription, and detach on teardown.

**Why:** global visibility without global mutability keeps undo, CRDT, and invariants in one place.

### 4. Dependency direction is UI → business → IO

```
presentations  →  useCases  →  repositories | stores | services
                    handlers (private; registered for Command)
```

- Business/IO never imports presentation code (`business-no-presentations`).
- Only use cases orchestrate repositories (`usecases-only-write-boundary-to-repositories`).
- Dedicated worker entries live in a workers folder (module-level or in the infra area) with shared protocol types in models, started via `new Worker(new URL('…', import.meta.url))` rather than direct or Vite `?worker` imports (`module-runtime-no-worker-imports`); in-process worker test doubles live in a testing folder. One-shot file read or extraction workers acting as I/O adapters belong to a repository, with cancellation, deadline and teardown; the use case supplies business authority.
- Repositories never import any module's use cases, handlers or presentation code (`repositories-no-business`), and avoid foreign stores/events; same-module store access stays a thin adapter.
- Models, events, services, validators, and transformers stay pure (`*-are-pure` / `*-must-stay-pure`). Keep vendor and library runtime handles out of them and public data payloads; a module may call the library it owns. Type-only references inside that module are allowed, as are React types in presentation.
- Replay and projection computations use recorded identities, times and seeds; creation boundaries may
  mint values once and carry them in the resulting data. The static guard rejects direct property reads
  of ambient clock and random APIs, `Date()` with any arguments, and `new Date()` with no arguments
  in production module transformers, including literal bracket and global forms. It allows
  `new Date(recordedTimestamp)` and does not follow helpers or aliases, so review those separately.

Modules follow the tier order and form no cycle. The module tier manifest places every module in a tier and says which tiers it may depend on. The `moduleTiers` gate in the dependency boundary check aggregates every production import, re-export, dynamic `import()` and type-only edge to module pairs, fails an upward cross-module edge, and reports every module-level cycle; edges with presentation code on either end, tests, and testing-folder helpers are outside it. The gate has no baseline: the manifest's `allowedCycles` and `acceptedTierEdges`, each with its reason, are its only accepted rows, and `--write-baseline` refuses it. A module's tier follows its role, never its current imports, so an upward or cyclic edge is either removed or argued in review as a reasoned manifest entry — never fixed by moving a module to the tier its imports want. Nightly runs the gate inside `pnpm deps:validate`, so an upward or cyclic module edge fails there.

**Why:** reversing the arrow couples domain logic to React lifecycle and makes RT paths unknowable. File-level `no-circular` cannot see a cycle that runs through several modules, and a tier changed to fit today's imports erases the layering it encodes.

### 5. Leaf components stay dumb; composition shells use barrels

Place module-private display lifecycle coordination and view-side gesture adapters in the presentation helpers, and drawing and hit testing in the presentation renderers. Gesture adapters dispatch through the established action route; business decisions and writes remain in their use cases.

Views and hooks may import foreign contract barrels. Leaf presentation components and shared UI components must not reach business stores or useCases **directly** (`components-no-business-store-access`, `components-no-usecase-access`) or **transitively** (`components-no-usecase-transitively`), must not import presentation stores (`components-no-presentation-store-access`), and must not import views (`components-no-view-access`). Shared UI, app, and routes are contract-barrel-only (`external-module-contracts-only`). Same-module presentation code never imports repositories (`presentation-no-direct-repositories`), handlers (`presentation-no-direct-handlers`), services, validators or transformers (`presentation-no-direct-services-validators-transformers`), or the engine, runtime, worklets or workers folders (`presentation-no-engine-runtime-imports`); cross-module private paths are closed by `cross-module-index-only`. The other direction is closed too: non-presentation code never imports presentation stores or presentation context, even inside its own module (`presentation-stores-private-even-intra-module`, `presentation-context-private-even-intra-module`). All are **error**.

**Why:** leaf components that own business calls become untestable mini-views and trip the reachability gate.

### 6. Use-case types stay private; one function per file

Never `export type` from a use-case barrel (`no-usecase-type-exports-on-index`, on the main and types cruises), and never combine value and type specifiers in one export declaration — the architecture checker rejects that syntax so the type edge cannot hide. Consumers use local types or derive callable shapes with `ReturnType`/`Parameters`. Shared named types use the events barrel for payloads or the `T` of a public `Store<T>` for a store value. Each operation and I/O adapter file exports one function. Private type-only companions may contain declarations for related operations or adapters, with no runtime exports; use type-only imports and exports for type-system dependencies and same-module relative imports under the existing layer direction. Group and name them by responsibility; a suffix, singleton grouping, or zero function count does not admit startup, shared state, or a new role. `sourdaw/no-multiple-function-exports` limits function exports but does not classify zero-function files; review the companion constraints. Handlers stay private to their module; cross-module access is `get<Module>Handlers` from the use-case barrel.

**Why:** type re-exports freeze private shapes; multi-export wrappers become laundering barrels.

### 7. Repositories touch metal; engine does not import repositories

Use cases reach owner-private repositories for storage. An eager store may compose a domain-free shared storage adapter from the infra store layer with an owner-local codec and cache in its stores layer. Each caller owns its key, data scope, validation and failure policy. Preserve keys, formats, validation, and failure behavior unless deliberately revising the contract; update persisted-state path classification when a durable owner moves.

A completion marker for multiple writes must follow successful commit of every required transaction; request success alone is not a commit.

Storage reads that authorize automatic reconciliation distinguish failure from an empty success; callers do not reconcile after a failed read.

I/O (storage, Web Audio setup, desktop bridge calls) belongs in the module-root repositories layer. Nested repositories folders under use cases or presentation are not repository layers. Desktop bridge confinement (allowlist, mock rules, `desktop-ipc-only-in-repositories` **error**) is canonical in `desktop-platform` rule 4. The engine receives deps from use cases and never imports repositories (**error** `usecases-only-write-boundary-to-repositories`). AudioEngine's engine receives PluginHost commands and registry facts through collaborators (**error** `audio-engine-no-plugin-host-usecases`).

Model artifact HTTP and platform hashing belong in repositories. Keep consent, admission,
integrity decisions, cancellation and operation state at the use case; an artifact repository may
validate bytes before admitting them to its own cache.

Renderers may acquire WebGPU adapters and canvas formats in the realm owning their
canvas. They report failed device admission before canvas context acquisition to
their caller for fallback. Dedicated workers may acquire their own adapters.

**Why:** engine → repository couples graph/RT code to I/O and breaks the use-case write boundary.

One-shot worker clients retire on reply, send failure, crash, unreadable message, or a timeout or abort supplied by the caller. First settlement clears the timer and handlers and terminates once; callers own authorization to apply results to project state.

Infra worker entries and their local helper closure must resolve and remain independent of the app
composition root, domain modules, helpers and desktop IPC. The worker-spawn gate follows helper imports, re-exports
and types and rejects nonliteral dynamic imports. Packages resolved by TypeScript are leaves. Browser
bundle and runtime compatibility are established separately. Keep archive helpers suitable for that
worker realm.

## Anti-patterns

### CRITICAL — Boundary evasion (malicious compliance)

❌ Re-export a repository through a use-case file so the import path is “legal”.

✅ A real typed use case that owns the operation. Consumers import that function. For an existing violation, apply the architecture-violations skill.

## References

- Dependency-cruiser rules and the boundary check: a cache-free exact debt ratchet. Nightly runs `pnpm deps:validate`; inspect that result after cross-module changes.
- Module tier manifest: `allowedCycles` and `acceptedTierEdges` for the `moduleTiers` gate.
