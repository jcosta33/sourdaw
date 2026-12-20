/* SPDX-FileCopyrightText: Copyright Sourdaw Ltd. */
/* SPDX-License-Identifier: Apache-2.0 */
/** @type {import('dependency-cruiser').IConfiguration} */

// ----------------------------------------------------------------------------
// `pnpm deps:validate` runs scripts/check-dependency-boundaries.mjs. The script
// executes every cruise with --no-cache and rejects every error row:
//   1) this main cruise (value + tagged type-only edges; warnings remain visible)
//   2) scripts/boundaries/dependency-cruiser.reachability.cjs (causal component → useCases edges)
//   3) scripts/boundaries/dependency-cruiser.types.cjs (type-only boundary edges)
//   4) scripts/boundaries/dependency-cruiser.tests.cjs (test-inclusive barrel boundaries)
//   5) the contract-folder re-export register (static `export … from` rows over
//      every contract-folder file, compared against its required ledger, so a private
//      models/repositories/transformers symbol reaches a contract surface only
//      through a registered publication — dependency edges cannot see re-exports)
//   6) the module tier register (static module-pair edges checked against
//      scripts/boundaries/dependency-cruiser.module-tiers.cjs, plus every module-level cycle,
//      which file-level no-circular cannot see), compared exactly against that
//      manifest's reasoned allowances instead of a baseline file
// ----------------------------------------------------------------------------
// Sourdaw TypeScript module architecture enforcement
//
// Module boundary model (contract-folder barrels — migration complete):
//
//   REALIZED STATE: Each module exposes up to five independently-importable
//   contract surfaces. There is no module-root index.ts (0 exist).
//
//     import { addTrack }        from '#/modules/Arrangement/useCases';
//     import { trackStore }      from '#/modules/Arrangement/stores';
//     import type { FooEvent }   from '#/modules/Arrangement/events';
//     import { ArrangementView } from '#/modules/Arrangement/presentations/views';
//     import { configureX }      from '#/modules/Arrangement/ports'; // src/app and tests only (ADR 0074)
//
//   cross-module-index-only accepts ONLY the contract-folder form
//   (<module>/<contract>/index.ts). The old root-barrel form (<module>/index.ts,
//   or the bare <module> root) was removed in Tier 1; importing it is
//   unresolvable and fails (not-to-unresolvable) + tsgo.
//
//   Contract-folder barrel rules:
//     - <contract>/index.ts may only re-export from files in its own folder.
//     - No root index.ts in any module.
//     - Same module: use relative paths, never #/modules/<Self>/<contract>.
//
//   Private folders (never importable cross-module):
//     models/, repositories/, services/, validators/, transformers/,
//     presentations/hooks|stores|context|components|renderers/,
//     engine/, worklets/, workers/, runtime/, errors/, handlers/.
//
// Intra-module dependency direction:
//   presentations/ → useCases → repositories / stores / validators / services
//
// ----------------------------------------------------------------------------

// ------------------------------
// Regex helpers
// ------------------------------
const {
    MODELS_MUST_BE_TITLE_CASE,
    MODULE_ROOT,
    SOURCE_FILE_RE,
    SPEC_FILE_RE,
    STORY_FILE_RE,
    DESKTOP_IPC_ONLY_IN_REPOSITORIES,
} = require('./scripts/boundaries/dependency-cruiser.shared.cjs');

// Private presentation subfolders
const PRIVATE_PRESENTATION_FOLDERS =
    '(presentations/hooks/|presentations/stores/|presentations/context/|presentations/components/|presentations/renderers/)';

const MODULE_PRESENTATION_PATH_NOT = ['^src/modules/[^/]+/presentations/'];

// ------------------------------
// Config
// ------------------------------
module.exports = {
    forbidden: [
        // --------------------------------------------------------------------
        // The rules for `presentations/stores/`, `presentations/context/` and
        // `runtime/` match no file today; they guard those folders if a module adds one.
        // --------------------------------------------------------------------
        // Circular dependencies
        // --------------------------------------------------------------------
        // Reports any cycle in the dependency graph, including cycles where one
        // or more edges use `await import(...)`. Dynamic import is NOT a free
        // escape hatch — it changes the static graph shape but the two modules
        // are still bidirectionally coupled at runtime, and `await import()` in
        // a hot path (e.g. audio scheduling) adds real promise/chunk overhead.
        //
        // The `dependencyTypesNot: ['dynamic-import']` filter below only
        // suppresses the reported edge when the *direct* from→to edge is dynamic
        // (it does not exclude the cycle if any other edge is static). That
        // matches the de-facto behaviour this project has been validating
        // against — cycles surface so each instance gets architectural scrutiny.
        //
        // Genuine table-driven dispatcher recursion (`executeAppAction` ↔
        // handlers) is the only case where `await import()` is structurally
        // unavoidable. For every other cycle, prefer a real fix: extract shared
        // logic into a third file, flip an ownership edge, or emit a
        // signal/event instead of calling back. See
        // `.agents/skills/architecture-violations/SKILL.md` rule 1 (fix the
        // violation properly — never hack around the rules).
        {
            name: 'no-circular',
            // NOTE: the file-level cycles have all been cleared (`depcruise src`
            // reports 0 cycles), so this now lands at `error` to lock in the
            // cleared state. (The previous `warn` premise — ~630 pre-existing
            // barrel-mediated cycles — is stale and no longer applies.)
            severity: 'error',
            comment:
                'Circular dependencies cause non-deterministic module-load order ' +
                '(Vite HMR / Vitest hoisting) and can break inject() runtime resolution. ' +
                '`await import(...)` is NOT a free break — the cycle still exists at runtime, ' +
                'and using dynamic import purely to silence this rule is fake compliance. ' +
                'Prefer extracting shared logic into a third file, flipping an ownership edge, ' +
                'or emitting a signal instead of a call-back.',
            from: {},
            to: {
                circular: true,
                dependencyTypesNot: ['dynamic-import'],
            },
        },

        // --------------------------------------------------------------------
        // Cross-module boundaries
        // --------------------------------------------------------------------
        {
            name: 'cross-module-index-only',
            severity: 'error',
            comment:
                'Cross-module imports must target a contract-folder barrel: ' +
                '<module>/useCases/index.ts, <module>/stores/index.ts, ' +
                '<module>/events/index.ts, <module>/ports/index.ts (composition root only, ADR 0074), ' +
                'or <module>/presentations/views/index.ts. ' +
                'Direct imports into models/, repositories/, handlers/, or any non-barrel path are forbidden.',
            from: {
                path: MODULE_ROOT,
            },
            to: {
                path: '^src/modules/',
                pathNot: [
                    '^$1$2/', // same module may import its own internals freely
                    // Only contract-folder barrels are accepted; module-root barrels are not.
                    '^src/modules/[^/]+/(useCases|events|stores|ports|presentations/views)/index(?:\\.ts)?$',
                ],
            },
        },

        {
            name: 'external-module-contracts-only',
            severity: 'error',
            comment:
                'Shared UI, app composition, and routes may import modules only through contract-folder barrels. ' +
                'Private module files remain private outside src/modules/ too.',
            from: {
                path: '^src/(app|components|routes)/',
            },
            to: {
                path: '^src/modules/',
                pathNot: '^src/modules/[^/]+/(useCases|events|stores|ports|presentations/views)/index(?:\\.ts)?$',
            },
        },

        {
            name: 'module-index-contract-only',
            severity: 'error',
            comment:
                'The architecture checker rejects module-root index.ts files outright. If this config is run ' +
                'directly, this defense-in-depth rule prevents a reintroduced root barrel from exporting anything ' +
                'except useCases/, events/, stores/, ports/, and presentations/views/ within the same module. ' +
                'Importing from handlers/, models/, repositories/, services/, validators/, transformers/, ' +
                'presentations/hooks/, presentations/components/, presentations/context/, ' +
                'engine/, runtime/, worklets/, or workers/ is forbidden.',
            from: {
                path: '^(src/modules/[^/]+)/index\\.ts$',
            },
            to: {
                path: '^$1/',
                pathNot: ['^$1/(useCases|events|stores|ports|presentations/views)/'],
            },
        },

        {
            name: 'contract-barrel-scope',
            severity: 'error',
            comment:
                'A contract-folder barrel (<module>/<contract>/index.ts) may only re-export ' +
                'from files within its own folder (<module>/<contract>/). ' +
                'Importing from sibling contract folders, models/, repositories/, or other private ' +
                'folders is forbidden — each barrel has a self-contained scope.',
            from: {
                path: '^(src/modules/[^/]+)/(useCases|events|stores|ports|presentations/views)/index\\.ts$',
            },
            to: {
                path: '^$1/',
                pathNot: ['^$1/$2/'],
            },
        },

        {
            name: 'no-models-repos-transformers-in-index',
            severity: 'error',
            comment:
                'Contract-folder barrels must never import or re-export models, repositories, or transformers from anywhere. ' +
                'A carrier file beside the barrel re-exporting the same private folders is refused by the static re-export guard in ' +
                'scripts/check-dependency-boundaries.mjs — dependency edges cannot tell that laundering re-export from a legitimate internal import.',
            from: {
                path: '^(src/modules/[^/]+)/(useCases|events|stores|ports|presentations/views)/index\\.ts$',
            },
            to: {
                path: '/(models|repositories|transformers)/',
            },
        },

        {
            name: 'no-relative-cross-module-imports',
            severity: 'error',
            comment:
                'Cross-module imports must use the #/modules/ alias and target a barrel. ' +
                'Relative imports (../../) are only allowed within the same module.',
            from: {
                path: MODULE_ROOT,
            },
            to: {
                path: '^src/modules/',
                pathNot: '^$1$2/', // target path must NOT start with the same module root
                dependencyTypes: ['local'], // dependency-cruiser marks both relative and tsconfig-alias imports as local
                dependencyTypesNot: ['aliased', 'aliased-tsconfig', 'aliased-tsconfig-paths'],
            },
        },

        {
            name: 'no-internal-barrel-import',
            severity: 'error',
            comment:
                'Files inside a module must not import any index.ts of their own module: the retired module-root ' +
                'barrel, a contract-folder barrel, or a nested barrel. Import implementation files directly using ' +
                'relative paths.',
            from: {
                path: '^' + MODULE_ROOT.slice(1),
            },
            to: {
                path: '^$1$2/(?:index|.+/index)\\.ts$',
            },
        },

        {
            name: 'no-usecase-type-exports-on-index',
            severity: 'error',
            comment:
                'Contract barrels must not re-export types from useCases/. Both cruises enforce it: this main ' +
                'cruise emits type-only edges (tsPreCompilationDeps: specify), and scripts/boundaries/dependency-cruiser.types.cjs ' +
                'sources this definition from here by name, so it must stay in this file.',
            from: {
                path: '^(src/modules/[^/]+)/(index|(useCases|events|stores|ports|presentations/views)/index)\\.ts$',
            },
            to: {
                path: '^$1/useCases/',
                dependencyTypes: ['type-only'],
            },
        },

        // --------------------------------------------------------------------
        // Presentation boundaries
        // --------------------------------------------------------------------
        {
            name: 'presentation-no-direct-services-validators-transformers',
            severity: 'error',
            comment:
                'Presentation code must not access services, validators, or transformers directly. Consume use cases instead.',
            from: {
                path: '^' + MODULE_ROOT.slice(1) + 'presentations/.+' + SOURCE_FILE_RE,
            },
            to: {
                path: '^$1$2/(services|validators|transformers)/.+' + SOURCE_FILE_RE,
            },
        },
        {
            name: 'presentation-stores-private-even-intra-module',
            severity: 'error',
            comment:
                'presentations/stores/ are private to the presentation layer. Use business-layer stores/ for shared state.',
            from: {
                path: '^' + MODULE_ROOT.slice(1) + '(?!presentations/).*' + SOURCE_FILE_RE,
            },
            to: {
                path: '^$1$2/presentations/stores/.+' + SOURCE_FILE_RE,
            },
        },

        {
            name: 'presentation-context-private-even-intra-module',
            severity: 'error',
            comment:
                'presentations/context/ is private to the presentation layer and should not be imported from business layers.',
            from: {
                path: '^' + MODULE_ROOT.slice(1) + '(?!presentations/).*' + SOURCE_FILE_RE,
            },
            to: {
                path: '^$1$2/presentations/context/.+' + SOURCE_FILE_RE,
            },
        },

        {
            name: 'components-no-usecase-access',
            severity: 'error',
            comment:
                'Leaf components (module presentations/components and shared src/components) must not ' +
                'import any module useCases/ or ports/ (same-module or foreign). Route business operations through ' +
                'hooks or views; pass callbacks into leaves as props.',
            from: {
                path: `(^${MODULE_ROOT.slice(1)}presentations/components/|^src/components/).+${SOURCE_FILE_RE}`,
            },
            to: {
                path: 'src/modules/[^/]+/(useCases|ports)/.+' + SOURCE_FILE_RE,
            },
        },

        {
            name: 'components-no-business-store-access',
            severity: 'error',
            comment:
                'Leaf components (module presentations/components and shared src/components) must not ' +
                'import any module business-layer stores/ (same-module or foreign). Views and hooks ' +
                'retain the public read contract; pass state into leaf components as props.',
            from: {
                path: `(^${MODULE_ROOT.slice(1)}presentations/components/|^src/components/).+${SOURCE_FILE_RE}`,
            },
            to: {
                // Any module's business stores (not presentations/stores)
                path: 'src/modules/[^/]+/stores/.+' + SOURCE_FILE_RE,
            },
        },

        {
            name: 'components-no-presentation-store-access',
            severity: 'error',
            comment: 'Presentational components must not import presentation stores directly. Use hooks or props.',
            from: {
                path: '^' + MODULE_ROOT.slice(1) + 'presentations/components/.+' + SOURCE_FILE_RE,
            },
            to: {
                path: '^$1$2/presentations/stores/.+' + SOURCE_FILE_RE,
            },
        },

        {
            name: 'components-no-view-access',
            severity: 'error',
            comment:
                'Presentational components must not import views (own or foreign). Views compose components; ' +
                'lift data to the parent view and pass it as props.',
            from: {
                path: `(^${MODULE_ROOT.slice(1)}presentations/components/|^src/components/).+${SOURCE_FILE_RE}`,
            },
            to: {
                path: 'src/modules/[^/]+/presentations/views/.+' + SOURCE_FILE_RE,
            },
        },

        {
            name: 'presentation-no-direct-repositories',
            severity: 'error',
            comment:
                'Presentation code cannot access repositories directly. Go through a use case or a presentation hook calling a use case.',
            from: {
                path: '^' + MODULE_ROOT.slice(1) + 'presentations/.+' + SOURCE_FILE_RE,
            },
            to: {
                path: '^$1$2/repositories/.+' + SOURCE_FILE_RE,
            },
        },

        {
            name: 'presentation-no-direct-handlers',
            severity: 'error',
            comment:
                'Presentation code cannot access handlers/ directly. Go through a use case or a presentation hook calling a use case.',
            from: {
                path: '^' + MODULE_ROOT.slice(1) + 'presentations/.+' + SOURCE_FILE_RE,
            },
            to: {
                path: '^$1$2/handlers/.+' + SOURCE_FILE_RE,
            },
        },

        {
            name: 'presentation-no-engine-runtime-imports',
            severity: 'error',
            comment: 'Presentation code cannot import engine/, runtime/, worklets/, or workers/ directly.',
            from: {
                path: '^' + MODULE_ROOT.slice(1) + 'presentations/.+' + SOURCE_FILE_RE,
            },
            to: {
                path: '^$1$2/(engine|runtime|worklets|workers)/.+' + SOURCE_FILE_RE,
            },
        },

        // --------------------------------------------------------------------
        // Business/core boundaries
        // --------------------------------------------------------------------
        {
            name: 'business-no-presentations',
            severity: 'error',
            comment:
                'Business and IO layers must not import from any presentations/ (own or foreign) — ' +
                'dependencies flow UI → business → IO, never back up. Move the shared code down to the ' +
                'layer that needs it, or keep renderer/UI factories under presentations/ and call them ' +
                'from views/hooks only.',
            from: {
                path: '^' + MODULE_ROOT.slice(1) + '(?!presentations/).*' + SOURCE_FILE_RE,
            },
            to: {
                path: 'src/modules/[^/]+/presentations/.+' + SOURCE_FILE_RE,
            },
        },

        {
            name: 'usecases-only-write-boundary-to-repositories',
            severity: 'error',
            comment: 'Within a module, only useCases/ may orchestrate repositories/.',
            from: {
                path: '^' + MODULE_ROOT.slice(1) + '(?!useCases/|repositories/).*' + SOURCE_FILE_RE,
            },
            to: {
                path: '^$1$2/repositories/.+' + SOURCE_FILE_RE,
            },
        },

        {
            name: 'repositories-no-business',
            severity: 'error',
            comment:
                'Repositories are the IO / persistence edge: they must not import useCases/, handlers/, ' +
                'presentations/, events/, or foreign stores. Orchestration and cross-module contracts belong ' +
                'in use cases. Same-module stores remain allowed for existing thin persistence adapters.',
            from: {
                path: '^' + MODULE_ROOT.slice(1) + 'repositories/.+' + SOURCE_FILE_RE,
            },
            to: {
                path: 'src/modules/[^/]+/(useCases|ports|handlers|presentations|events|stores)/.+' + SOURCE_FILE_RE,
                pathNot: '^$1$2/stores/',
            },
        },

        {
            name: 'stores-no-same-module-usecase-import',
            severity: 'error',
            comment:
                'Stores are the public read contract; they must not import their own module useCases/. ' +
                'That inverts the declared dependency direction (presentations → useCases → repositories / ' +
                'stores / services). Relocate orchestration into useCases/, or extract a pure predicate / type ' +
                'into models/ so both layers can share it without a store → useCase edge.',
            from: {
                path: '^' + MODULE_ROOT.slice(1) + 'stores/.+' + SOURCE_FILE_RE,
            },
            to: {
                path: '^$1$2/useCases/.+' + SOURCE_FILE_RE,
            },
        },

        {
            name: 'models-are-pure',
            severity: 'error',
            comment:
                'Domain models are pure module-owned data. They must not import useCases, stores, events, IO, ' +
                'handlers, services, validators, transformers, presentation, engine, worklets, workers, or runtime ' +
                'from any module.',
            from: {
                path: '^' + MODULE_ROOT.slice(1) + 'models/.+' + SOURCE_FILE_RE,
            },
            to: {
                path:
                    'src/modules/[^/]+/' +
                    '(useCases|ports|repositories|stores|events|handlers|services|validators|transformers|presentations|engine|worklets|workers|runtime)/.+' +
                    SOURCE_FILE_RE,
            },
        },

        {
            name: 'events-are-pure',
            severity: 'error',
            comment:
                'Event contracts must stay pure: they may import the events and models of their own module, the events/ barrels of other modules, ' +
                'plus shared utils/infra. They may never import useCases/, repositories/, stores/, ' +
                'handlers/, presentations/, engine/, worklets/, workers/, runtime/, services/, ' +
                'validators/, or transformers/ from any module.',
            from: {
                path: '^' + MODULE_ROOT.slice(1) + 'events/.+' + SOURCE_FILE_RE,
            },
            to: {
                path:
                    'src/modules/[^/]+/' +
                    '(useCases|ports|repositories|stores|handlers|presentations|engine|worklets|workers|runtime|services|validators|transformers)/.+' +
                    SOURCE_FILE_RE,
            },
        },

        {
            name: 'transformers-must-stay-pure',
            severity: 'error',
            comment:
                'Transformers must remain pure. They may not import business, IO, event, UI, engine, or runtime layers.',
            from: {
                path: '^' + MODULE_ROOT.slice(1) + 'transformers/.+' + SOURCE_FILE_RE,
            },
            to: {
                path:
                    'src/modules/[^/]+/' +
                    '(repositories|useCases|ports|stores|events|handlers|presentations|engine|worklets|workers|runtime)/.+' +
                    SOURCE_FILE_RE,
            },
        },

        {
            name: 'services-must-stay-pure',
            severity: 'error',
            comment:
                'Services are stateless domain helpers. They may not import use cases, stores, repositories, ' +
                'events, handlers, presentation, engine, worklets, or runtime from any module.',
            from: {
                path: '^' + MODULE_ROOT.slice(1) + 'services/.+' + SOURCE_FILE_RE,
            },
            to: {
                path:
                    'src/modules/[^/]+/' +
                    '(useCases|ports|stores|repositories|events|handlers|presentations|engine|worklets|workers|runtime)/.+' +
                    SOURCE_FILE_RE,
            },
        },

        {
            name: 'validators-must-stay-pure',
            severity: 'error',
            comment:
                'Validators are pure domain checks. They may not import use cases, stores, repositories, ' +
                'events, handlers, presentation, engine, worklets, or runtime from any module.',
            from: {
                path: '^' + MODULE_ROOT.slice(1) + 'validators/.+' + SOURCE_FILE_RE,
            },
            to: {
                path:
                    'src/modules/[^/]+/' +
                    '(useCases|ports|stores|repositories|events|handlers|presentations|engine|worklets|workers|runtime)/.+' +
                    SOURCE_FILE_RE,
            },
        },

        // --------------------------------------------------------------------
        // Engine / runtime / worklets / workers
        // --------------------------------------------------------------------
        {
            name: 'worklets-no-module-runtime-imports',
            severity: 'error',
            comment:
                'AudioWorklet files must remain isolated from business, repository, engine, runtime, Worker, and presentation code.',
            from: {
                path: '^' + MODULE_ROOT.slice(1) + 'worklets/.+' + SOURCE_FILE_RE,
            },
            to: {
                path:
                    'src/modules/[^/]+/' +
                    '(useCases|ports|repositories|stores|services|validators|events|handlers|engine|runtime|workers|presentations)/.+' +
                    SOURCE_FILE_RE,
            },
        },

        {
            name: 'module-runtime-no-worklet-imports',
            severity: 'error',
            comment:
                'Use cases, repositories, stores, handlers, and presentations must not import module worklet internals. ' +
                'The engine-owned AudioWorkletNode is the only application entrypoint for a worklet module.',
            from: {
                path:
                    '^src/modules/[^/]+/(useCases|ports|repositories|stores|handlers|presentations)/.+' +
                    SOURCE_FILE_RE,
            },
            to: {
                path: '^src/modules/[^/]+/worklets/.+' + SOURCE_FILE_RE,
            },
        },

        {
            name: 'worklets-no-app-helper-or-desktop-ipc',
            severity: 'error',
            comment: 'Worklets must not depend on src/helpers/ or desktop IPC.',
            from: {
                path: '^' + MODULE_ROOT.slice(1) + 'worklets/.+' + SOURCE_FILE_RE,
            },
            to: {
                path: '^(src/helpers/|src/utils/desktopBridge\\.ts$)|/@tauri-apps/',
            },
        },

        {
            name: 'workers-no-module-runtime-imports',
            severity: 'error',
            comment:
                'Dedicated Worker files must remain isolated from business, repository, store, engine, runtime, and presentation code.',
            from: {
                path: '^' + MODULE_ROOT.slice(1) + 'workers/.+' + SOURCE_FILE_RE,
            },
            to: {
                path:
                    'src/modules/[^/]+/' +
                    '(useCases|ports|repositories|stores|services|validators|events|handlers|engine|runtime|presentations)/.+' +
                    SOURCE_FILE_RE,
            },
        },

        {
            name: 'module-runtime-no-worker-imports',
            severity: 'error',
            comment:
                'Use cases, repositories, stores, handlers, and presentations must not import Worker internals, ' +
                'including a Vite ?worker import. They start a Worker with new Worker(new URL(..., import.meta.url)), ' +
                'which is a URL reference rather than an import edge, so the worker spawns gate in ' +
                'scripts/check-dependency-boundaries.mjs checks that every such target lives in a workers/ folder.',
            from: {
                path:
                    '^src/modules/[^/]+/(useCases|ports|repositories|stores|handlers|presentations)/.+' +
                    SOURCE_FILE_RE,
            },
            to: {
                path: '^src/modules/[^/]+/workers/.+' + SOURCE_FILE_RE,
            },
        },

        {
            name: 'workers-no-app-helper-or-desktop-ipc',
            severity: 'error',
            comment: 'Dedicated Workers must not depend on src/helpers/ or desktop IPC.',
            from: {
                path: '^' + MODULE_ROOT.slice(1) + 'workers/.+' + SOURCE_FILE_RE,
            },
            to: {
                path: '^(src/helpers/|src/utils/desktopBridge\\.ts$)|/@tauri-apps/',
            },
        },

        {
            name: 'engine-no-own-application-layers',
            severity: 'error',
            comment:
                "engine/ is the runtime layer below its own module's use cases: it must not import that module's " +
                'useCases/, handlers/, or repositories/. Whoever builds an engine object passes those collaborators in ' +
                "(constructor deps, factory options, or a composition-root port). Foreign modules' contract barrels " +
                'remain governed by cross-module-index-only.',
            from: {
                path: '^src/modules/([^/]+)/engine/.+' + SOURCE_FILE_RE,
            },
            to: {
                path: '^src/modules/$1/(useCases|ports|handlers|repositories)/.+' + SOURCE_FILE_RE,
            },
        },

        {
            name: 'audio-engine-no-plugin-host-usecases',
            severity: 'error',
            comment: 'AudioEngine runtime receives PluginHost commands and registry facts through its collaborators.',
            from: { path: '^src/modules/AudioEngine/engine/.+' + SOURCE_FILE_RE },
            to: { path: '^src/modules/PluginHost/useCases/.+' + SOURCE_FILE_RE },
        },

        // --------------------------------------------------------------------
        // React confinement
        // --------------------------------------------------------------------
        {
            name: 'react-only-in-presentation',
            severity: 'error',
            comment: 'React belongs only in presentations/. Business and I/O layers must stay React-free.',
            from: {
                path: '^src/.+',
                // presentations/ (all module variants) plus legitimate shared-UI
                // and React-binding infra: src/components|app|routes are shared
                // UI; src/infra/store holds the useSyncExternalStore hooks and
                // src/utils/UI holds React UI hooks — all legitimately React.
                pathNot: [
                    ...MODULE_PRESENTATION_PATH_NOT,
                    '^src/components/',
                    '^src/app/',
                    '^src/routes/',
                    '^src/infra/store/',
                    // DialogService: confirm/prompt/notify React views + hooks,
                    // relocated from Workspace presentation into the shared kernel
                    // (ADR 0011 W6.1). React-binding UI infra, like infra/store above.
                    '^src/infra/dialogService/',
                    '^src/utils/UI/',
                ],
            },
            to: {
                // Resolved-path match: the pnpm store resolves a real `import …
                // from 'react'` to a path ending in /react/index.js. The old
                // '^react$|^react/' bare-specifier pattern never matched a
                // resolved path, so this rule silently never fired.
                //
                // We match /react/index PLUS the automatic-runtime entries
                // react/jsx-runtime and react/jsx-dev-runtime. With tsconfig
                // `"jsx": "react-jsx"` the TS compiler injects a react/jsx-runtime
                // import, but only into files that actually contain JSX. Under
                // tsPreCompilationDeps: 'specify' (main options) the cruise reads
                // that real TS program, so pure non-React files (e.g.
                // src/infra/errors/result.ts, src/utils/DOM/createRafBatcher.ts)
                // no longer carry a synthetic jsx-runtime edge. That closed the 2
                // false positives that had blocked PR #339's two-pattern, so the
                // rule now governs the runtime entries too and still lands at
                // error/0: every genuine React consumer (including any explicit
                // react/jsx-runtime import) lives in presentation/shared-UI/binding
                // infra and is exempted via from.pathNot, while a runtime import
                // from business/IO is now correctly flagged.
                path: ['/react/index', 'react/jsx-(?:dev-)?runtime'],
                dependencyTypes: ['npm'],
            },
        },

        {
            name: 'react-dom-only-in-presentation',
            severity: 'error',
            comment: 'react-dom belongs only in presentations/.',
            from: {
                path: '^src/.+',
                pathNot: [
                    ...MODULE_PRESENTATION_PATH_NOT,
                    '^src/components/',
                    '^src/app/',
                    '^src/routes/',
                    '^src/infra/store/',
                    '^src/infra/dialogService/',
                    '^src/utils/UI/',
                ],
            },
            to: {
                // Resolved-path match (see react-only-in-presentation above).
                path: '/react-dom/',
                dependencyTypes: ['npm'],
            },
        },

        // --------------------------------------------------------------------
        // Desktop IPC confinement
        // --------------------------------------------------------------------
        DESKTOP_IPC_ONLY_IN_REPOSITORIES,

        // --------------------------------------------------------------------
        // Helpers purity
        // --------------------------------------------------------------------
        {
            name: 'helpers-no-module-imports',
            severity: 'error',
            comment: 'src/helpers/ must not become a shadow architecture layer for module-specific behavior.',
            from: {
                path: '^src/helpers/',
            },
            to: {
                path: '^src/modules/',
            },
        },

        {
            name: 'utils-no-module-imports',
            severity: 'error',
            comment: 'src/utils/ must remain module-agnostic and may not import from src/modules/.',
            from: {
                path: '^src/utils/',
            },
            to: {
                path: '^src/modules/',
            },
        },

        {
            name: 'infra-no-module-imports',
            severity: 'error',
            comment: 'src/infra/ must remain module-agnostic and may not import from src/modules/.',
            from: {
                path: '^src/infra/',
            },
            to: {
                path: '^src/modules/',
            },
        },

        {
            name: 'production-code-no-composition-root',
            severity: 'error',
            comment:
                'The composition root depends on modules, never the reverse. A module, shared UI or cross-cutting ' +
                'file that imports src/app closes a cycle through bootstrap and could fill its own ports outside ' +
                'the composition root (ADR 0065). Test helpers may import the src/app fill helpers.',
            from: {
                path: '^src/(modules|components|infra|helpers|utils)/',
                pathNot: ['/__tests__/', '/testing/'],
            },
            to: {
                path: '^src/app/',
            },
        },

        {
            name: 'ports-barrel-composition-root-only',
            severity: 'error',
            comment:
                "A module's ports/ barrel exports the fills of its registered ports. Only the composition root " +
                'fills a port (ADR 0065, ADR 0074), so only src/app and test helpers may import a ports barrel; ' +
                'any other importer could replace a collaborator the composition root registered.',
            from: {
                path: '^src/',
                pathNot: ['^src/app/', '/__tests__/', '/testing/'],
            },
            to: {
                path: '^src/modules/[^/]+/ports/index(?:\\.ts)?$',
            },
        },

        // --------------------------------------------------------------------
        // General hygiene
        // --------------------------------------------------------------------
        MODELS_MUST_BE_TITLE_CASE,
        {
            name: 'not-to-unresolvable',
            severity: 'error',
            comment:
                'A dependency could not be resolved (broken or deleted import). Fix the import path or remove the dead import.',
            from: {},
            to: {
                couldNotResolve: true,
                // The resolver matches the `exports` map with the query attached; Vite strips it first.
                pathNot: '^@automerge/automerge/automerge\\.wasm\\?url$',
            },
        },
        {
            name: 'not-to-spec',
            severity: 'error',
            comment: 'Production code must not depend on spec/test files.',
            from: {},
            to: {
                path: SPEC_FILE_RE,
            },
        },
        {
            name: 'not-to-story',
            severity: 'error',
            comment: 'Production code must not depend on Storybook stories.',
            from: {
                path: '^src/',
                pathNot: SPEC_FILE_RE,
            },
            to: {
                path: STORY_FILE_RE,
            },
        },
        {
            name: 'not-to-fixture-or-mock',
            severity: 'error',
            comment: 'Production code should not depend on fixtures or mocks.',
            from: {
                path: '^src/',
                pathNot: SPEC_FILE_RE,
            },
            to: {
                path: '(^|/)(__fixtures__|fixtures|mocks?)/',
            },
        },
        {
            name: 'not-to-test-helper',
            severity: 'error',
            comment:
                'Production code must not depend on test helpers under __tests__/ or testing/. Those helpers are ' +
                'exempt from the ports-barrel and re-export checks, so a production import would let one carry a ' +
                'registered-port fill onto a contract barrel (ADR 0074).',
            from: {
                path: '^src/',
                pathNot: [SPEC_FILE_RE, '/__tests__/', '/testing/'],
            },
            to: {
                path: '/(__tests__|testing)/',
            },
        },
        {
            name: 'not-to-dev-dep',
            severity: 'error',
            comment:
                'Production code depends on an npm package listed in devDependencies. Move it to dependencies if it ships.',
            from: {
                path: '^src/',
                // Test-support files legitimately import dev-only test tooling
                // (vitest, @testing-library, mocks). They are excluded from the
                // production bundle, so a dev-dep import there is fine. Without
                // these exemptions, removing includeOnly surfaces 5 such files.
                pathNot: [SPEC_FILE_RE, '__tests__/', '/testing/', 'setupTests', '\\.mock\\.'],
            },
            to: {
                dependencyTypes: ['npm-dev'],
                dependencyTypesNot: ['type-only'],
                pathNot: ['node_modules/@types/'],
            },
        },
        {
            name: 'optional-deps-used',
            severity: 'info',
            comment: 'Optional dependency used; this should be intentional.',
            from: {},
            to: {
                dependencyTypes: ['npm-optional'],
            },
        },
        {
            name: 'peer-deps-used',
            severity: 'warn',
            comment: 'Peer dependency used; this should be intentional.',
            from: {},
            to: {
                dependencyTypes: ['npm-peer'],
            },
        },
        {
            name: 'no-orphans',
            // Specs are excluded from the main graph, so helpers owned by __tests__
            // must be excluded as well. Every remaining row is a production orphan
            // and stays visible until it is integrated or removed.
            severity: 'warn',
            comment:
                'Module is not imported by anything and is not an entry point (orphan). Likely dead code. ' +
                'Warn pending a dead-module cleanup pass.',
            from: {
                orphan: true,
                pathNot: [
                    '\\.d\\.ts$',
                    '(^|/)index\\.ts$',
                    '/testing/',
                    '/__tests__/',
                    'src/main',
                    'src/setupTests',
                    'vite-env',
                    'src/routes/',
                    // Dynamic Worker entrypoints referenced through
                    // new Worker(new URL(..., import.meta.url)).
                    '^src/modules/Transport/workers/schedulerWorker\\.ts$',
                    '^src/modules/MIDI/workers/midiImportWorker\\.ts$',
                    '^src/modules/BrowserAi/workers/tfjsInferenceWorker\\.ts$',
                    '^src/modules/AudioEngine/workers/recordingWorker\\.ts$',
                    // Reachable type/helper files imported by runtime code, but
                    // currently invisible to dependency-cruiser's orphan graph.
                    '^src/modules/Project/useCases/dawProject/dawProjectTypes\\.ts$',
                    '^src/modules/MIDI/useCases/grooveExtraction/helpers\\.ts$',
                    '^src/modules/Collaboration/useCases/collaborationQueries\\.ts$',
                    '^src/modules/AudioEngine/repositories/audioDecoding/wasmDecoding/helpers\\.ts$',
                    '^src/infra/store/storage/LocalStorageKeys\\.ts$',
                ],
            },
            to: {},
        },
    ],

    options: {
        doNotFollow: {
            path: ['node_modules'],
        },
        exclude: {
            path: '\\.(spec|test)\\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$',
        },
        // includeOnly intentionally removed (Tier 2/3 hardening): scoping the graph
        // to src/application pruned the leaf node_modules edge, which made the
        // React/react-dom/desktop-IPC confinement rules silently never match the
        // pnpm-resolved package path. doNotFollow (below) still prevents traversal
        // *into* node_modules while keeping the from→package leaf edge visible.
        // Emit type-only edges (import type / type-position references) into the
        // main graph and tag them, matching scripts/boundaries/dependency-cruiser.types.cjs. Flipped
        // from the previous default (transpile-only: type-only edges invisible to
        // the main cruise). Under 'specify' the main cruise sees the same graph the
        // types cruise does, so type-only boundary violations can no longer slip
        // past the main contract set, and type-only consumers keep their importers
        // from being miscounted as orphans.
        tsPreCompilationDeps: 'specify',
        moduleSystems: ['cjs', 'es6'],
        enhancedResolveOptions: {
            exportsFields: ['exports'],
            conditionNames: ['import', 'require', 'node', 'default', 'types'],
            mainFields: ['module', 'main', 'types', 'typings'],
            aliasFields: ['browser'],
        },
        skipAnalysisNotInRules: true,
        reporterOptions: {
            dot: {
                collapsePattern: 'node_modules/(?:@[^/]+/[^/]+|[^/]+)',
            },
            archi: {
                collapsePattern:
                    '^(?:packages|src|lib(s?)|app(s?)|bin|test(s?)|spec(s?))/[^/]+|node_modules/(?:@[^/]+/[^/]+|[^/]+)',
            },
            text: {
                highlightFocused: true,
            },
        },
        tsConfig: { fileName: 'tsconfig.json' },
    },
};
