import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { cruise } from 'dependency-cruiser';
import extractDepcruiseConfig from 'dependency-cruiser/config-utl/extract-depcruise-config';

import { describe, expect, it } from 'vitest';

import { findModuleTierState, moduleTiersVerdict } from '../check-dependency-boundaries.mjs';

const require = createRequire(import.meta.url);
const { tiers, modules } = require('../boundaries/dependency-cruiser.module-tiers.cjs');
const manifest = {
    tiers,
    modules: { Arrangement: modules.Arrangement, WorkspaceShell: modules.WorkspaceShell },
};

const shellZoom = 'src/modules/WorkspaceShell/useCases/togglePanel/zoomOperations/zoomToSelection.ts';
const timelineHook = 'src/modules/Arrangement/presentations/hooks/useTimelineInteractions.ts';
const arrangementUseCase = 'src/modules/Arrangement/useCases/readWorkspace.ts';

async function withFixture(files: Record<string, string>, run: (root: string) => Promise<void>): Promise<void> {
    const root = mkdtempSync(join(tmpdir(), 'module-direction-'));
    try {
        for (const moduleName of Object.keys(manifest.modules)) {
            mkdirSync(join(root, 'src/modules', moduleName), { recursive: true });
        }
        for (const [path, contents] of Object.entries(files)) {
            const file = join(root, path);
            mkdirSync(dirname(file), { recursive: true });
            writeFileSync(file, contents);
        }
        await run(root);
    } finally {
        rmSync(root, { force: true, recursive: true });
    }
}

const legalComposition = {
    [timelineHook]: [
        "import { workspaceStore } from '#/modules/WorkspaceShell/stores';",
        "import { setWorkspaceMode } from '#/modules/WorkspaceShell/useCases';",
        "export const interact = () => { if (workspaceStore.value) { setWorkspaceMode('clip'); } };",
    ].join('\n'),
    'src/modules/WorkspaceShell/stores/index.ts': 'export const workspaceStore = { value: true };',
    'src/modules/WorkspaceShell/useCases/index.ts': 'export const setWorkspaceMode = (_mode: string) => {};',
    'src/modules/Arrangement/stores/index.ts': 'export const clipSelectionStore = { value: [] };',
    'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '#/*': ['src/*'] } } }),
    [shellZoom]: [
        "import { clipSelectionStore } from '#/modules/Arrangement/stores';",
        'export const zoom = () => clipSelectionStore.value;',
    ].join('\n'),
};

describe('Arrangement and WorkspaceShell dependency direction', () => {
    it('admits presentation reads and shell composition, but rejects the same read in Arrangement core', async () => {
        await withFixture(legalComposition, async (root) => {
            const state = findModuleTierState(root, manifest);
            expect(state.findings).toEqual([]);
            expect(state.rows).toEqual([]);
            expect(moduleTiersVerdict({ rows: state.rows, manifest })).toMatchObject({ ok: true });
            const graph = await cruiseFixture(root);
            expect(graph.summary.violations).toEqual([]);
            expect(graph.modules).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        source: timelineHook,
                        dependencies: expect.arrayContaining([
                            expect.objectContaining({
                                resolved: 'src/modules/WorkspaceShell/stores/index.ts',
                                couldNotResolve: false,
                            }),
                            expect.objectContaining({
                                resolved: 'src/modules/WorkspaceShell/useCases/index.ts',
                                couldNotResolve: false,
                            }),
                        ]),
                    }),
                    expect.objectContaining({
                        source: shellZoom,
                        dependencies: expect.arrayContaining([
                            expect.objectContaining({
                                resolved: 'src/modules/Arrangement/stores/index.ts',
                                couldNotResolve: false,
                            }),
                        ]),
                    }),
                ])
            );
        });

        await withFixture(
            {
                ...legalComposition,
                [arrangementUseCase]:
                    "import { workspaceStore } from '#/modules/WorkspaceShell/stores';\nexport const read = () => workspaceStore.value;\n",
            },
            async (root) => {
                const state = findModuleTierState(root, manifest);
                expect(state.findings).toEqual([]);
                expect(state.rows).toEqual([
                    { type: 'module-cycle', members: ['Arrangement', 'WorkspaceShell'] },
                    { type: 'module-tier', from: 'Arrangement', to: 'WorkspaceShell' },
                ]);
                expect([...state.details.values()]).toEqual([
                    `core domain may not depend on shell; e.g. ${arrangementUseCase}:1`,
                ]);
                expect(moduleTiersVerdict({ rows: state.rows, manifest })).toMatchObject({
                    ok: false,
                    novel: state.rows,
                    stale: [],
                });
                const graph = await cruiseFixture(root);
                expect(graph.summary.violations).toEqual([]);
                expect(graph.modules).toEqual(
                    expect.arrayContaining([
                        expect.objectContaining({
                            source: arrangementUseCase,
                            dependencies: expect.arrayContaining([
                                expect.objectContaining({
                                    resolved: 'src/modules/WorkspaceShell/stores/index.ts',
                                    couldNotResolve: false,
                                }),
                            ]),
                        }),
                    ])
                );
            }
        );
    });
});

type CruiseGraph = {
    summary: { violations: Array<{ from: string; to: string; rule: { name: string; severity: string } }> };
    modules: Array<{ source: string; dependencies: Array<{ resolved: string; couldNotResolve: boolean }> }>;
};

async function cruiseFixture(root: string): Promise<CruiseGraph> {
    const config = await extractDepcruiseConfig(resolve(import.meta.dirname, '../../.dependency-cruiser.cjs'));
    const names = ['business-no-presentations', 'cross-module-index-only'];
    const rules = names.map((name) => {
        const rule = config.forbidden?.find((candidate) => candidate.name === name);
        if (!rule) {
            throw new Error(`Missing ${name} rule`);
        }
        return rule;
    });
    const result = await cruise(['src'], {
        baseDir: root,
        tsConfig: { fileName: join(root, 'tsconfig.json') },
        ruleSet: { forbidden: rules },
        outputType: 'json',
        validate: true,
    });
    if (typeof result.output !== 'string') {
        throw new TypeError('Expected dependency-cruiser JSON');
    }
    const graph: CruiseGraph = JSON.parse(result.output);
    return graph;
}

describe('business to presentation direction', () => {
    it('rejects a foreign presentation carrier even though module tiers exclude it', async () => {
        const importer = 'src/modules/Arrangement/useCases/openView.ts';
        const target = 'src/modules/WorkspaceShell/presentations/views/index.ts';
        await withFixture(
            {
                [importer]:
                    "import { view } from '#/modules/WorkspaceShell/presentations/views';\nexport const open = () => view;\n",
                [target]: 'export const view = 1;\n',
                'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '#/*': ['src/*'] } } }),
            },
            async (root) => {
                const tierState = findModuleTierState(root, manifest);
                expect(tierState.findings).toEqual([]);
                expect(tierState.rows).toEqual([]);
                const graph = await cruiseFixture(root);
                expect(graph.summary.violations).toEqual([
                    expect.objectContaining({
                        from: importer,
                        to: target,
                        rule: expect.objectContaining({ name: 'business-no-presentations', severity: 'error' }),
                    }),
                ]);
            }
        );
    });
});
