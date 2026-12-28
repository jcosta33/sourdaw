# Boundary Enforcement — Laundering Patterns and How We Close Them

A green `pnpm deps:validate` run is **not** proof the architecture is intact. Dependency-cruiser
enforces resolved import **edges**, including tagged type-only edges when configured. It does not
fully understand symbol provenance or write-surface breadth. This doc is the
durable checklist of the ways a real boundary violation can slip past the tooling, and the concrete
mechanism this repo uses to close each one.

This complements the boundary model in
[03-typescript-module.md](./03-typescript-module.md) (§3.3, §4, §6). When you add or change a
boundary rule, check it against every row below.

## The gates

`pnpm deps:validate` (`scripts/check-dependency-boundaries.mjs`) first runs its static source
guards, then seven gates. Each compares its rows exactly against what it accepts, so repaired debt
cannot stay silently authorized: five gates require zero rows, the contract re-export gate compares
its required ledger, and module tiers compare the reasoned allowances in its manifest ([03 §7.5](./03-typescript-module.md#75-module-tiers)):

| Gate                    | Source                                                   | Sees                                                    |
| ----------------------- | -------------------------------------------------------- | ------------------------------------------------------- |
| main                    | `.dependency-cruiser.cjs`                                | value + tagged type-only edges (`tsPreCompilationDeps`) |
| contract re-export reg. | static `export … from` syntax reader                     | re-exports of private folders from contract folders     |
| module tiers            | `scripts/boundaries/dependency-cruiser.module-tiers.cjs` | module-pair edges against tiers; module-level cycles    |
| worker spawns           | static AST reader                                        | `new Worker(new URL(…))` and `?worker` targets          |
| reachability            | `scripts/boundaries/dependency-cruiser.reachability.cjs` | transitive causal edges                                 |
| types                   | `scripts/boundaries/dependency-cruiser.types.cjs`        | type-only-specific duplicate boundary rules             |
| tests                   | `scripts/boundaries/dependency-cruiser.tests.cjs`        | test-inclusive barrel boundaries                        |

## Module direction and runtime coupling

Trace the invoking code, the imported export and the operation it reaches to establish where
responsibility and runtime coupling live. The module tiers gate excludes edges with a
presentation endpoint; views and hooks can read foreign store barrels and call owner operations,
while shell use cases can compose core contracts. A core use case reading shell state reverses that
direction and can also close a core module cycle. The main `business-no-presentations` rule checks
the separate core-to-presentation direction that tiers exclude. Inspect presentation-inclusive
cycles too; a green core graph does not prove they are absent.

When sharing an Arrangement operation, expose a narrow Arrangement-owned operation through its
contract path, preserve the allowed dependency direction, and keep shell callers out of its runtime
dependencies. A reverse shell dependency can close a cycle.

## Worker spawns

`new Worker(new URL('./x.ts', import.meta.url))` is a URL reference, not an import, so dependency-cruiser
never draws an edge to the worker entry and the `workers-*` isolation rules reach it only by file location.
An entry outside a `workers/` folder would run unconstrained code on another thread with no rule applying.
The **worker spawns** gate closes this: it reads every `new Worker(...)` and `new SharedWorker(...)`, every
import specifier whose Vite query carries `worker` or `sharedworker` (including `?worker&inline`), and every
`import.meta.glob(pattern, { query: '?worker' })` call whose query option carries one (also `?worker&inline`
or `?sharedworker`) in production code under `src/`, resolves the target,
and reports a row unless it lies under `src/modules/<Module>/workers/` or `src/infra/<area>/workers/`.
Vite turns each matched glob file into a Worker constructor, so the gate resolves the glob pattern against
the same `workers/` rule; a glob names a set, so only its location is checked. A target
that is not a string literal is a row too, since nothing can check where it points; that includes a
template-literal dynamic import whose literal text carries a worker query, such as
``import(`./${name}?worker&inline`)``. `?worker&url` is a worklet
processor URL and is governed by `worklets/` instead. A specifier built at run time, such as `import(path)`, is
invisible to static readers in general and stays a review matter outside the infra worker closure. For
an explicitly named infra worker entry, the gate resolves it and follows local imports, re-exports, type imports
and literal dynamic imports through helpers. It rejects unresolved dependencies, nonliteral dynamic
imports, paths into `src/app`, `src/modules`, `src/helpers` or desktop IPC, and checkout files outside
the source inventory. Packages resolved by
TypeScript are leaves. Browser bundle and runtime compatibility are established separately. Keep shared
archive helpers independent of application code. Cycles are visited once. Public worklets and Electron
are outside this closure check.

The Electron shutdown watchdog is an inline Node eval worker, outside this browser spawn gate and
running in its own Node realm. `electron/__tests__/shutdownWatchdog.spec.ts` checks the source passed
to its constructor for the permitted literal `node:worker_threads` require and rejects representative
other loader syntax. This small syntax check is not a sandbox or a general dependency-closure proof;
review new loading forms and capabilities explicitly. `electron/__tests__/shutdown.spec.ts` exercises
the real worker's synchronous-hang deadline in a subprocess and its cleanup through the timer seam.

## The six laundering patterns

1. **Type-only imports still need type-aware rules.** The main cruise sets
   `tsPreCompilationDeps: 'specify'`, so `import type` edges are emitted and tagged `type-only`, and
   its rules see them alongside value edges (for example `no-usecase-type-exports-on-index` filters
   to `type-only`). The **types cruise**
   (`scripts/boundaries/dependency-cruiser.types.cjs`) is a second pass that applies the selected
   boundary rules to `dependencyTypes: ['type-only']` as type-only twins (`<rule>-type-only`, except
   `no-usecase-type-exports-on-index` keeps its name), plus scoped Oxlint
   `sourdaw/no-type-only-private-module-import`. A deep type import from `src/app`/`src/routes` is
   caught by the main `external-module-contracts-only` rule and by its types-cruise twin.

2. **Re-export laundering through a barrel.** A legal contract barrel (or a use-case file) can
   `export { fn } from '../repositories/Y'` and launder a private symbol out through a public
   surface; dep-cruiser cannot read re-export provenance. The edge rules anchored to
   `<contract>/index.ts` see only the barrel's own hop, so a carrier file beside the barrel —
   re-exporting a private symbol and re-exported by the barrel in turn — used to pass clean.
   → **Covered in supported forms by** `contract-barrel-scope` (a `<contract>/index.ts` may re-export only from its own
   folder), `no-models-repos-transformers-in-index`, `no-usecase-type-exports-on-index` (both
   cruises), Oxlint `sourdaw/no-usecase-repository-reexport`, and the **contract-folder re-export
   register** in `scripts/check-dependency-boundaries.mjs`. The scanner checks direct and supported
   bound re-exports from contract folders to `models/`, `repositories/`, and `transformers/`,
   including export-side renames. Import-side aliases can escape its binding resolution. An exact
   ledger row records an exception. Supported unregistered rows fail the gate. Review whether the
   exception preserves ownership.

3. **Adapter / bridge-file laundering.** A rule anchored only to a vendor package misses callers
   that reach the same capability _through_ a thin in-repo adapter.
   → **Closed by** widening the rule's `to` target to the adapter itself: `desktop-ipc-only-in-repositories`
   (`scripts/boundaries/dependency-cruiser.shared.cjs`) matches `(/@tauri-apps/ | ^src/utils/desktopBridge.ts$)`, so only
   module-root `repositories/` and the exact bridge adapter may originate IPC; every other caller of
   the bridge is now an error. The `@tauri-apps` half of that pattern outlived the shell it named and
   stays as a reintroduction guard: the dependency is deleted, so any import of it anywhere is an error.

4. **Rules anchored to a retired file layout.** A rule whose `from`/`to` regex points at a file
   shape that no longer exists (e.g. a module-root `index.ts`) silently never matches the real
   barrel.
   → **Closed by** re-anchoring every barrel rule to the live contract-folder form
   `(useCases|events|stores|presentations/views)/index.ts` (`cross-module-index-only`,
   `contract-barrel-scope`, `no-models-repos-transformers-in-index`, …). The retired module-root
   barrel is rejected outright by the architecture checker: a module-root `index.ts` is an error.

5. **`from`-scope exclusions.** A cross-module rule scoped `from: ^src/modules/` never inspects an
   importer that lives _outside_ that prefix (`src/app`, `src/components`, `src/routes`,
   `src/infra`, `src/utils`, `src/helpers`) but still reaches module internals.
   → **Closed by** a dedicated origin rule per non-module root, all carried into the types cruise:
   `external-module-contracts-only` (`^src/(app|components|routes)/`, barrels only) and the
   total-ban `infra-no-module-imports`, `utils-no-module-imports`, `helpers-no-module-imports`.

6. **Violation classes with no rule at all.** The contract-barrel rule only checks that the import
   _path_ is a barrel — it says nothing about layering _direction_ or write-surface breadth. A
   `models/` file importing `useCases/`, a repository calling a use case, a `stores/` file that _is_
   a use case, or a cross-module `store.set()` all pass.
   → **Partly covered by** direction/purity rules (`models-are-pure`, `events-are-pure`,
   `repositories-no-business`, `usecases-only-write-boundary-to-repositories`) and scoped Oxlint
   (`sourdaw/no-repository-usecase-import` (error), `sourdaw/no-model-layer-upward-import`,
   `sourdaw/no-foreign-store-write`). A few structural variants (e.g. a `stores/` file that is
   really a use case) remain open decisions in the architecture open-decision docket, not silent
   gaps.

## Rule of thumb

Before trusting a green run, ask of any new boundary: _would a type-only edge evade it? a re-export?
a bridge file? an importer outside `src/modules/`? does it constrain direction, or only the import
path?_ If any answer is "yes/only-path," the rule is value-edge-shaped and needs a types-cruise twin
and/or a scoped AST companion.

## Coverage and ownership

`scripts/runLint.ts` runs the Oxlint plugin configuration `.oxlint-plugins.json`, which loads
`sourdaw` from `scripts/lint/sourdaw.mjs` and enables these rules at scoped error severity.
The retained ESLint stage serves other rules. `.oxlintrc.json` does not own these local rules.
A pure mapping belongs in a transformer. Repository I/O stays behind the owner operation. Review
wrapper authority and runtime side effects.

`no-foreign-store-write` detects named foreign store instances and local const aliases using `set`
or `update`. It does not follow write-bearing owner exports, indirect callbacks, or wrappers. Review
those paths for owner transaction and lifecycle guarantees. Do not turn an escape into an approved API.
