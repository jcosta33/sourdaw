/* SPDX-FileCopyrightText: Copyright the Sourdaw contributors */
/* SPDX-License-Identifier: Apache-2.0 */
/** @type {import('dependency-cruiser').IConfiguration} */

// Dependency validation runs every cruise with --no-cache and rejects
// any error row while warnings stay visible. It covers value and tagged
// type-only edges, reachability, type-only boundaries, test-inclusive barrel
// boundaries, contract re-exports (a private symbol may reach a contract
// surface only through a registered publication — dependency edges cannot see
// re-exports), and module tiers (static module-pair edges checked against
// reasoned allowances rather than a baseline file, plus every module-level
// cycle that file-level no-circular cannot see).
//
// Sourdaw TypeScript module architecture enforcement.
//
// A module may expose contract-folder barrels for use cases, stores, events,
// ports and presentation views, and has no module-root barrel.
//
// For example:
//
//     import { addTrack }        from '#/modules/Arrangement/useCases';
//     import { trackStore }      from '#/modules/Arrangement/stores';
//     import type { FooEvent }   from '#/modules/Arrangement/events';
//     import { ArrangementView } from '#/modules/Arrangement/presentations/views';
//     import { configureX }      from '#/modules/Arrangement/ports';
//
// Cross-module imports may target only a contract-folder barrel; the old
// root-barrel form is unresolvable. A contract-folder barrel may re-export
// only from its own folder. Models, repositories, services, validators,
// transformers, engine, worklets, workers, runtime, errors, handlers and
// private presentation internals are never importable cross-module.
// Dependencies flow from presentation to use cases to repositories, stores,
// validators and services.

const {
    MODELS_MUST_BE_TITLE_CASE,
    MODULE_ROOT,
    NO_INTERNAL_BARREL_IMPORT,
    SOURCE_FILE_RE,
    SPEC_FILE_RE,
    STORY_FILE_RE,
    DESKTOP_IPC_ONLY_IN_REPOSITORIES,
} = require('./scripts/boundaries/dependency-cruiser.shared.cjs');

const PRIVATE_PRESENTATION_FOLDERS =
    '(presentations/hooks/|presentations/stores/|presentations/context/|presentations/components/|presentations/renderers/)';

const MODULE_PRESENTATION_PATH_NOT = ['^src/modules/[^/]+/presentations/'];

module.exports = {
    forbidden: [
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
        // signal/event instead of calling back. Fix the violation properly —
        // never hack around the rules.
        {
            name: 'no-circular',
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

        {
            name: 'cross-module-index-only',
            severity: 'error',
            comment:
                'Cross-module imports must target a contract-folder barrel: ' +
                '<module>/useCases/index.ts, <module>/stores/index.ts, ' +
                '<module>/events/index.ts, <module>/ports/index.ts (composition root only, ADR 0075), ' +
                'or <module>/presentations/views/index.ts. ' +
                'Direct imports into models/, repositories/, handlers/, or any non-barrel path are forbidden.',
            from: {
                path: MODULE_ROOT,
            },
            to: {
                path: '^src/modules/',
                pathNot: [
                    '^$1$2/',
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
                pathNot: '^$1$2/',
                dependencyTypes: ['local'], // dependency-cruiser marks both relative and alias imports as local
                dependencyTypesNot: ['aliased', 'aliased-tsconfig', 'aliased-tsconfig-paths'],
            },
        },

        NO_INTERNAL_BARREL_IMPORT,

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

        {
            name: 'react-only-in-presentation',
            severity: 'error',
            comment: 'React belongs only in presentations/. Business and I/O layers must stay React-free.',
            from: {
                path: '^src/.+',
                // Presentation code plus legitimate shared UI and React-binding
                // infrastructure: shared components, app and routes are shared
                // UI; the store layer holds the useSyncExternalStore hooks and
                // the UI utility layer holds React UI hooks.
                pathNot: [
                    ...MODULE_PRESENTATION_PATH_NOT,
                    '^src/components/',
                    '^src/app/',
                    '^src/routes/',
                    '^src/infra/store/',
                    // DialogService: confirm/prompt/notify React views and hooks,
                    // React-binding UI infrastructure like the store layer above.
                    '^src/infra/dialogService/',
                    '^src/utils/UI/',
                ],
            },
            to: {
                // Resolved-path match: pnpm resolves a real React import to the
                // React package's entry, so a bare-specifier pattern never
                // matches. Match the React entry plus the automatic runtime
                // entries. The compiler injects a runtime import only into files
                // that contain JSX, so pure non-React files carry no synthetic
                // edge. Genuine consumers in presentation, shared UI or binding
                // infrastructure stay exempted through from.pathNot, while a
                // runtime import from business or I/O is flagged.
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

        DESKTOP_IPC_ONLY_IN_REPOSITORIES,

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
                'fills a port (ADR 0065, ADR 0075), so only src/app and test helpers may import a ports barrel; ' +
                'any other importer could replace a collaborator the composition root registered.',
            from: {
                path: '^src/',
                pathNot: ['^src/app/', '/__tests__/', '/testing/'],
            },
            to: {
                path: '^src/modules/[^/]+/ports/index(?:\\.ts)?$',
            },
        },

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
                'registered-port fill onto a contract barrel (ADR 0075).',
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
                // production bundle, so a dev-dependency import there is fine.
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
            // Tests are excluded from the main graph, so helpers they own must be
            // excluded as well. Every remaining row is a production orphan and
            // stays visible until it is integrated or removed.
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
        // Scoping the graph once pruned the leaf node_modules edge, which made
        // the React/react-dom/desktop-IPC confinement rules silently never match
        // the pnpm-resolved package path. doNotFollow still prevents traversal
        // into node_modules while keeping the from→package leaf edge visible.
        // Emit and tag type-only edges in the main graph so type-only boundary
        // violations cannot slip past the main contract set and type-only
        // consumers keep their importers from being miscounted as orphans.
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
