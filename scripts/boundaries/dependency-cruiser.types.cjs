/* SPDX-FileCopyrightText: Copyright the Sourdaw contributors */
/* SPDX-License-Identifier: Apache-2.0 */

/*
 * Type-edge cruise: a focused second pass that applies selected architecture
 * boundary rules from the main config to type-only edges only. The main cruise
 * already emits and tags type-only edges (`tsPreCompilationDeps: 'specify'`),
 * so these edges are not invisible to it; this pass keeps a separate
 * type-only-scoped rule set.
 *
 * Run via `pnpm deps:validate` (third cruise). The checker uses --no-cache
 * and requires zero error rows.
 */

const mainConfig = require('../../.dependency-cruiser.cjs');

const TYPE_ONLY_RULE_NAMES = new Set([
    'cross-module-index-only',
    'external-module-contracts-only',
    'module-index-contract-only',
    'contract-barrel-scope',
    'no-models-repos-transformers-in-index',
    'no-relative-cross-module-imports',
    'no-internal-barrel-import',
    'no-usecase-type-exports-on-index',
    'presentation-no-direct-services-validators-transformers',
    'presentation-stores-private-even-intra-module',
    'presentation-context-private-even-intra-module',
    'components-no-usecase-access',
    'components-no-business-store-access',
    'components-no-presentation-store-access',
    'components-no-view-access',
    'presentation-no-direct-repositories',
    'presentation-no-direct-handlers',
    'presentation-no-engine-runtime-imports',
    'business-no-presentations',
    'usecases-only-write-boundary-to-repositories',
    'repositories-no-business',
    'models-are-pure',
    'events-are-pure',
    'transformers-must-stay-pure',
    'services-must-stay-pure',
    'validators-must-stay-pure',
    'worklets-no-module-runtime-imports',
    'module-runtime-no-worklet-imports',
    'worklets-no-app-helper-or-desktop-ipc',
    'workers-no-module-runtime-imports',
    'module-runtime-no-worker-imports',
    'workers-no-app-helper-or-desktop-ipc',
    'engine-no-own-application-layers',
    'audio-engine-no-plugin-host-usecases',
    'react-only-in-presentation',
    'react-dom-only-in-presentation',
    'desktop-ipc-only-in-repositories',
    'helpers-no-module-imports',
    'utils-no-module-imports',
    'infra-no-module-imports',
    'production-code-no-composition-root',
    'ports-barrel-composition-root-only',
]);

const typeOnlyRules = mainConfig.forbidden
    .filter((rule) => TYPE_ONLY_RULE_NAMES.has(rule.name))
    .map((rule) => ({
        ...rule,
        name: rule.name === 'no-usecase-type-exports-on-index' ? rule.name : `${rule.name}-type-only`,
        to: {
            ...rule.to,
            dependencyTypes: ['type-only'],
        },
    }));

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
    forbidden: typeOnlyRules,
    options: {
        doNotFollow: {
            path: ['node_modules'],
        },
        exclude: {
            path: '\\.(spec|test)\\.(ts|tsx)$',
        },
        // Emit type-only edges and tag them so the rule above can match.
        tsPreCompilationDeps: 'specify',
        moduleSystems: ['cjs', 'es6'],
        enhancedResolveOptions: {
            extensions: ['.ts', '.tsx', '.js', '.cjs', '.mjs', '.json', '.d.ts'],
            exportsFields: ['exports'],
            conditionNames: ['import', 'require', 'node', 'default', 'types'],
            mainFields: ['module', 'main', 'types', 'typings'],
            aliasFields: ['browser'],
        },
        skipAnalysisNotInRules: true,
        tsConfig: { fileName: 'tsconfig.json' },
    },
};
