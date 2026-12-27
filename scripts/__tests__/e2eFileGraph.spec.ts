import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { cruiseFileGraph, type CruiseScope } from '../e2eFileGraph';

// Real dependency-cruiser runs over disposable fixtures: the guards under test decide whether a graph
// can be trusted at all, so a mocked resolver would observe nothing.
const GRAPH_CASE_TIMEOUT_MS = 30_000;
const SCOPE: CruiseScope = {
    roots: ['src', 'public'],
    exclude: '(?:^|/)__tests__/|\\.(spec|test)\\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$',
    doNotFollow: 'node_modules',
};
const TUNER = 'src/modules/Tuner/presentations/components/TunerDisplay.tsx';
const PANEL = 'src/modules/Tuner/presentations/views/TunerPanel.tsx';
const BARREL = 'src/modules/Tuner/presentations/views/index.ts';
const SHELL = 'src/modules/WorkspaceShell/presentations/views/AppShell.tsx';
const CRUST = 'src/modules/Crust/presentations/views/CrustPanel.tsx';
const CRUST_BARREL = 'src/modules/Crust/presentations/views/index.ts';

const folders: string[] = [];

function temporaryRoot(prefix: string): string {
    const folder = mkdtempSync(join(tmpdir(), prefix));
    folders.push(folder);
    return folder;
}

function symlinkFixture(prefix: string): { container: string; physical: string; link: string } {
    const container = temporaryRoot(prefix);
    const physical = join(container, 'physical');
    const link = join(container, 'link');
    mkdirSync(physical);
    symlinkSync(physical, link);
    return { container, physical, link };
}

function writeSources(root: string, sources: Readonly<Record<string, string>>): void {
    for (const [path, content] of Object.entries(sources)) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), content);
    }
}

afterEach(() => {
    vi.unstubAllEnvs();
    for (const folder of folders.splice(0)) {
        rmSync(folder, { recursive: true, force: true });
    }
});

const ALIASED_SOURCES = {
    [TUNER]: 'export const tuner = 1;',
    [PANEL]: "import { tuner } from '../components/TunerDisplay'; export const panel = tuner;",
    [BARREL]: "export * from './TunerPanel';",
    [CRUST]: `import { tuner } from '#/modules/Tuner/presentations/components/TunerDisplay';
        export const crust = tuner;`,
    [CRUST_BARREL]: "export * from './CrustPanel';",
    [SHELL]: "import '#/modules/Tuner/presentations/views'; import '#/modules/Crust/presentations/views';",
    'public/wasm/decoder.js': 'export const decoder = true;',
};

function sourcesOf(graph: Awaited<ReturnType<typeof cruiseFileGraph>>): string[] {
    if (graph.kind !== 'modules') {
        throw new Error(`expected a module graph, got: ${graph.reason}`);
    }
    return graph.modules.map((node) => node.source).sort();
}

function dependenciesOf(graph: Awaited<ReturnType<typeof cruiseFileGraph>>, source: string): string[] {
    if (graph.kind !== 'modules') {
        throw new Error(`expected a module graph, got: ${graph.reason}`);
    }
    const node = graph.modules.find((candidate) => candidate.source === source);
    if (node === undefined) {
        throw new Error(`graph has no node for ${source}`);
    }
    return node.dependencies.map((dependency) => dependency.resolved).sort();
}

describe('cruiseFileGraph', () => {
    it.each(['explicit', 'implicit', 'inherited'])(
        'resolves root aliases to the fixture root with an %s baseUrl',
        async (baseUrl) => {
            const root = temporaryRoot('sourdaw-file-graph-alias-');
            writeSources(root, ALIASED_SOURCES);
            const aliases = { '#/*': ['./src/*'] };
            if (baseUrl === 'inherited') {
                writeSources(root, {
                    'config/base.json': JSON.stringify({ compilerOptions: { baseUrl: '..', paths: aliases } }),
                    'tsconfig.json': JSON.stringify({ extends: './config/base.json' }),
                });
            } else {
                writeSources(root, {
                    'tsconfig.json': JSON.stringify({
                        compilerOptions: baseUrl === 'explicit' ? { baseUrl: '.', paths: aliases } : { paths: aliases },
                    }),
                });
            }

            const graph = await cruiseFileGraph(root, SCOPE);

            expect(sourcesOf(graph)).toEqual(Object.keys(ALIASED_SOURCES).sort());
            expect(dependenciesOf(graph, SHELL)).toEqual([BARREL, CRUST_BARREL].sort());
            expect(dependenciesOf(graph, CRUST)).toEqual([TUNER]);
        },
        GRAPH_CASE_TIMEOUT_MS
    );

    it.each(['TS_NODE_PROJECT', 'TS_NODE_BASEURL'] as const)(
        'refuses a caller %s alias override instead of trusting a shadowed graph',
        async (override) => {
            const root = temporaryRoot('sourdaw-file-graph-requested-');
            const shadow = temporaryRoot('sourdaw-file-graph-shadow-');
            vi.stubEnv('TS_NODE_PROJECT', '');
            vi.stubEnv('TS_NODE_BASEURL', '');
            const config = JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '#/*': ['./src/*'] } } });
            writeSources(root, { ...ALIASED_SOURCES, 'tsconfig.json': config });
            writeSources(shadow, {
                ...Object.fromEntries(Object.keys(ALIASED_SOURCES).map((path) => [path, 'export const shadow = 0;'])),
                'tsconfig.json': config,
            });
            expect(dependenciesOf(await cruiseFileGraph(root, SCOPE), CRUST)).toEqual([TUNER]);

            vi.stubEnv(override, override === 'TS_NODE_PROJECT' ? join(shadow, 'tsconfig.json') : shadow);

            expect(await cruiseFileGraph(root, SCOPE)).toEqual({
                kind: 'full',
                reason: 'caller TypeScript alias override prevents proving the requested root',
            });
        },
        GRAPH_CASE_TIMEOUT_MS
    );

    it(
        'refuses inherited implicit alias bases before a shadow graph can stand in for the root',
        async () => {
            const root = temporaryRoot('sourdaw-file-graph-inherited-base-');
            writeSources(root, {
                [TUNER]: 'export const tuner = true;',
                [SHELL]: "import '../../../Tuner/presentations/components/TunerDisplay';",
                'src/entry.ts': "import { target } from '#/target'; export const entry = target;",
                'src/target.ts': 'export const target = false;',
                'config/src/target.ts': `import { tuner } from '../../${TUNER}'; export const target = tuner;`,
                'public/.keep': '',
                'tsconfig.json': JSON.stringify({ extends: './config/base.json' }),
                'config/base.json': JSON.stringify({ compilerOptions: { paths: { '#/*': ['./src/*'] } } }),
            });

            expect(await cruiseFileGraph(root, SCOPE)).toEqual({
                kind: 'full',
                reason: 'TypeScript alias declaring base is not preserved by the dependency resolver',
            });
        },
        GRAPH_CASE_TIMEOUT_MS
    );

    it.each(['missing', 'malformed', 'invalid', 'missing-extends'])(
        'throws before graph traversal for %s TypeScript configuration',
        async (configuration) => {
            const root = temporaryRoot('sourdaw-file-graph-config-');
            writeSources(root, { 'src/entry.ts': 'export const entry = true;', 'public/.keep': '' });
            if (configuration !== 'missing') {
                let config = '{';
                if (configuration === 'invalid') {
                    config = JSON.stringify({ compilerOptions: { module: 'invalid-module' } });
                } else if (configuration === 'missing-extends') {
                    config = JSON.stringify({ extends: './missing.json' });
                }
                writeSources(root, { 'tsconfig.json': config });
            }

            await expect(cruiseFileGraph(root, SCOPE)).rejects.toThrow();
        },
        GRAPH_CASE_TIMEOUT_MS
    );

    it.each(['explicit', 'implicit', 'inherited'])(
        'resolves identical canonical graph nodes and dependencies for symlinked and physical roots with an %s baseUrl',
        async (baseUrl) => {
            const { physical, link } = symlinkFixture('sourdaw-file-graph-symlink-alias-');
            writeSources(physical, ALIASED_SOURCES);
            const aliases = { '#/*': ['./src/*'] };
            if (baseUrl === 'inherited') {
                writeSources(physical, {
                    'config/base.json': JSON.stringify({ compilerOptions: { baseUrl: '..', paths: aliases } }),
                    'tsconfig.json': JSON.stringify({ extends: './config/base.json' }),
                });
            } else {
                writeSources(physical, {
                    'tsconfig.json': JSON.stringify({
                        compilerOptions: baseUrl === 'explicit' ? { baseUrl: '.', paths: aliases } : { paths: aliases },
                    }),
                });
            }

            const physicalGraph = await cruiseFileGraph(physical, SCOPE);
            const symlinkGraph = await cruiseFileGraph(link, SCOPE);

            expect(sourcesOf(physicalGraph)).toEqual(Object.keys(ALIASED_SOURCES).sort());
            expect(dependenciesOf(physicalGraph, SHELL)).toEqual([BARREL, CRUST_BARREL].sort());
            expect(dependenciesOf(physicalGraph, CRUST)).toEqual([TUNER]);

            expect(sourcesOf(symlinkGraph)).toEqual(Object.keys(ALIASED_SOURCES).sort());
            expect(dependenciesOf(symlinkGraph, SHELL)).toEqual([BARREL, CRUST_BARREL].sort());
            expect(dependenciesOf(symlinkGraph, CRUST)).toEqual([TUNER]);
        },
        GRAPH_CASE_TIMEOUT_MS
    );

    it(
        'refuses inherited implicit alias bases through a symlinked root',
        async () => {
            const { physical, link } = symlinkFixture('sourdaw-file-graph-symlink-inherited-base-');
            writeSources(physical, {
                [TUNER]: 'export const tuner = true;',
                [SHELL]: "import '../../../Tuner/presentations/components/TunerDisplay';",
                'src/entry.ts': "import { target } from '#/target'; export const entry = target;",
                'src/target.ts': 'export const target = false;',
                'config/src/target.ts': `import { tuner } from '../../${TUNER}'; export const target = tuner;`,
                'public/.keep': '',
                'tsconfig.json': JSON.stringify({ extends: './config/base.json' }),
                'config/base.json': JSON.stringify({ compilerOptions: { paths: { '#/*': ['./src/*'] } } }),
            });

            expect(await cruiseFileGraph(link, SCOPE)).toEqual({
                kind: 'full',
                reason: 'TypeScript alias declaring base is not preserved by the dependency resolver',
            });
        },
        GRAPH_CASE_TIMEOUT_MS
    );

    it.each(['TS_NODE_PROJECT', 'TS_NODE_BASEURL'] as const)(
        'resolves aliases before refusing caller %s override through a symlinked root',
        async (override) => {
            const { physical, link } = symlinkFixture('sourdaw-file-graph-symlink-requested-');
            const shadow = temporaryRoot('sourdaw-file-graph-symlink-shadow-');
            vi.stubEnv('TS_NODE_PROJECT', '');
            vi.stubEnv('TS_NODE_BASEURL', '');
            const config = JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '#/*': ['./src/*'] } } });
            writeSources(physical, { ...ALIASED_SOURCES, 'tsconfig.json': config });
            writeSources(shadow, {
                ...Object.fromEntries(Object.keys(ALIASED_SOURCES).map((path) => [path, 'export const shadow = 0;'])),
                'tsconfig.json': config,
            });
            const graph = await cruiseFileGraph(link, SCOPE);
            expect(dependenciesOf(graph, CRUST)).toEqual([TUNER]);
            expect(dependenciesOf(graph, SHELL)).toEqual([BARREL, CRUST_BARREL].sort());

            vi.stubEnv(override, override === 'TS_NODE_PROJECT' ? join(shadow, 'tsconfig.json') : shadow);

            expect(await cruiseFileGraph(link, SCOPE)).toEqual({
                kind: 'full',
                reason: 'caller TypeScript alias override prevents proving the requested root',
            });
        },
        GRAPH_CASE_TIMEOUT_MS
    );

    it(
        'throws before graph traversal for a broken symlink root',
        async () => {
            const container = temporaryRoot('sourdaw-file-graph-broken-symlink-');
            const brokenLink = join(container, 'broken');
            symlinkSync(join(container, 'missing'), brokenLink);

            await expect(cruiseFileGraph(brokenLink, SCOPE)).rejects.toThrow();
        },
        GRAPH_CASE_TIMEOUT_MS
    );
});
