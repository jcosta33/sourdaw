import { posix } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    hasDynamicOrOpaqueReferenceToAny,
    propagateSymbolAwareAffectedFiles,
    type ModuleGraphView,
    type ResolvedSpecifier,
} from '../prAffectedUnitBarrelSymbols';

type GraphFixtureOptions = {
    files: Record<string, string | undefined>;
    importers: Record<string, string[]>;
    externals?: readonly string[];
    unresolved?: readonly string[];
};

function createFixtureGraph(options: GraphFixtureOptions): ModuleGraphView {
    const externalSet = new Set(options.externals ?? []);
    const unresolvedSet = new Set(options.unresolved ?? []);
    const importerSets = new Map<string, Set<string>>();
    for (const [target, sources] of Object.entries(options.importers)) {
        importerSets.set(target, new Set(sources));
    }
    const emptyImporters = new Set<string>();

    return {
        getImporters: (file: string) => importerSets.get(file) ?? emptyImporters,
        readSource: (file: string) => options.files[file],
        resolveSpecifier: (importer: string, specifier: string): Promise<ResolvedSpecifier> => {
            if (unresolvedSet.has(specifier)) {
                return Promise.resolve({ kind: 'unresolved' });
            }
            if (externalSet.has(specifier) || (!specifier.startsWith('./') && !specifier.startsWith('../'))) {
                return Promise.resolve({ kind: 'external' });
            }
            const cleanSpecifier = specifier.replace(/[?#].*$/u, '');
            const base = posix.normalize(posix.join(posix.dirname(importer), cleanSpecifier));
            for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`]) {
                if (candidate in options.files && options.files[candidate] !== undefined) {
                    return Promise.resolve({ kind: 'local', path: candidate });
                }
            }
            return Promise.resolve({ kind: 'unresolved' });
        },
    };
}

describe('propagateSymbolAwareAffectedFiles', () => {
    it('prunes unaffected specifiers through a pure barrel', async () => {
        const graph = createFixtureGraph({
            files: {
                'src/leafA.ts': 'export const a = 1;\n',
                'src/leafB.ts': 'export const b = 2;\n',
                'src/barrel.ts': "export { a } from './leafA';\nexport { b } from './leafB';\n",
                'src/specA.spec.ts': "import { a } from './barrel';\nvoid a;\n",
                'src/specB.spec.ts': "import { b } from './barrel';\nvoid b;\n",
            },
            importers: {
                'src/leafA.ts': ['src/barrel.ts'],
                'src/leafB.ts': ['src/barrel.ts'],
                'src/barrel.ts': ['src/specA.spec.ts', 'src/specB.spec.ts'],
            },
        });

        const affected = await propagateSymbolAwareAffectedFiles(['src/leafA.ts'], graph);
        expect(affected.has('src/specA.spec.ts')).toBe(true);
        expect(affected.has('src/specB.spec.ts')).toBe(false);
    });

    it('propagates across chained pure barrels with aliased re-exports and imports', async () => {
        const graph = createFixtureGraph({
            files: {
                'src/leafA.ts': 'export const a = 1;\n',
                'src/leafB.ts': 'export const b = 2;\n',
                'src/subBarrel.ts': "export { a as aMid } from './leafA';\nexport { b } from './leafB';\n",
                'src/topBarrel.ts': "export { aMid as aTop } from './subBarrel';\nexport { b } from './subBarrel';\n",
                'src/specA.spec.ts': "import { aTop as localA } from './topBarrel';\nvoid localA;\n",
                'src/specB.spec.ts': "import { b } from './topBarrel';\nvoid b;\n",
            },
            importers: {
                'src/leafA.ts': ['src/subBarrel.ts'],
                'src/leafB.ts': ['src/subBarrel.ts'],
                'src/subBarrel.ts': ['src/topBarrel.ts'],
                'src/topBarrel.ts': ['src/specA.spec.ts', 'src/specB.spec.ts'],
            },
        });

        const affected = await propagateSymbolAwareAffectedFiles(['src/leafA.ts'], graph);
        expect(affected.has('src/specA.spec.ts')).toBe(true);
        expect(affected.has('src/specB.spec.ts')).toBe(false);
    });

    it('treats barrels with type-only imports, type re-exports, type aliases, and interfaces as pure', async () => {
        const graph = createFixtureGraph({
            files: {
                'src/types.ts': 'export type Foo = { x: number };\nexport type Bar = { y: string };\n',
                'src/leafA.ts': 'export const a = 1;\n',
                'src/leafB.ts': 'export const b = 2;\n',
                'src/barrel.ts': [
                    "import type { Foo } from './types';",
                    "import { type Bar } from './types';",
                    'type LocalAlias = Foo;',
                    'interface LocalShape { bar: Bar; }',
                    "export type { Foo, LocalAlias, LocalShape } from './types';",
                    "export { a, type UnusedType } from './leafA';",
                    "export { b } from './leafB';",
                ].join('\n'),
                'src/specA.spec.ts': "import { a } from './barrel';\nvoid a;\n",
                'src/specB.spec.ts': "import { b } from './barrel';\nvoid b;\n",
            },
            importers: {
                'src/leafA.ts': ['src/barrel.ts'],
                'src/leafB.ts': ['src/barrel.ts'],
                'src/barrel.ts': ['src/specA.spec.ts', 'src/specB.spec.ts'],
            },
        });

        const affected = await propagateSymbolAwareAffectedFiles(['src/leafA.ts'], graph);
        expect(affected.has('src/specA.spec.ts')).toBe(true);
        expect(affected.has('src/specB.spec.ts')).toBe(false);
    });

    it('handles namespace re-exports and default re-exports accurately', async () => {
        const graph = createFixtureGraph({
            files: {
                'src/leafA.ts': 'export default 1;\nexport const extra = 2;\n',
                'src/leafB.ts': 'export const b = 3;\n',
                'src/barrel.ts': [
                    "export * as nsA from './leafA';",
                    "export { default as foo } from './leafA';",
                    "export { b as default, b } from './leafB';",
                ].join('\n'),
                'src/specNs.spec.ts': "import { nsA } from './barrel';\nvoid nsA;\n",
                'src/specFoo.spec.ts': "import { foo } from './barrel';\nvoid foo;\n",
                'src/specDefault.spec.ts': "import def from './barrel';\nvoid def;\n",
                'src/specB.spec.ts': "import { b } from './barrel';\nvoid b;\n",
            },
            importers: {
                'src/leafA.ts': ['src/barrel.ts'],
                'src/leafB.ts': ['src/barrel.ts'],
                'src/barrel.ts': [
                    'src/specNs.spec.ts',
                    'src/specFoo.spec.ts',
                    'src/specDefault.spec.ts',
                    'src/specB.spec.ts',
                ],
            },
        });

        const afterA = await propagateSymbolAwareAffectedFiles(['src/leafA.ts'], graph);
        expect(afterA.has('src/specNs.spec.ts')).toBe(true);
        expect(afterA.has('src/specFoo.spec.ts')).toBe(true);
        expect(afterA.has('src/specDefault.spec.ts')).toBe(false);
        expect(afterA.has('src/specB.spec.ts')).toBe(false);

        const afterB = await propagateSymbolAwareAffectedFiles(['src/leafB.ts'], graph);
        expect(afterB.has('src/specDefault.spec.ts')).toBe(true);
        expect(afterB.has('src/specB.spec.ts')).toBe(true);
        expect(afterB.has('src/specFoo.spec.ts')).toBe(false);
        expect(afterB.has('src/specNs.spec.ts')).toBe(false);
    });

    it('propagates wildcard exports while pruning explicitly shadowed exports', async () => {
        const graph = createFixtureGraph({
            files: {
                'src/leafA.ts': 'export const a = 1;\n',
                'src/leafB.ts': 'export const b = 2;\n',
                'src/barrel.ts': [
                    "export * from './leafA';",
                    "export { b } from './leafB';",
                    "export { ext } from 'external-pkg';",
                ].join('\n'),
                'src/specA.spec.ts': "import { a } from './barrel';\nvoid a;\n",
                'src/specB.spec.ts': "import { b } from './barrel';\nvoid b;\n",
                'src/specExt.spec.ts': "import { ext } from './barrel';\nvoid ext;\n",
            },
            importers: {
                'src/leafA.ts': ['src/barrel.ts'],
                'src/leafB.ts': ['src/barrel.ts'],
                'src/barrel.ts': ['src/specA.spec.ts', 'src/specB.spec.ts', 'src/specExt.spec.ts'],
            },
            externals: ['external-pkg'],
        });

        const affected = await propagateSymbolAwareAffectedFiles(['src/leafA.ts'], graph);
        expect(affected.has('src/specA.spec.ts')).toBe(true);
        expect(affected.has('src/specB.spec.ts')).toBe(false);
        expect(affected.has('src/specExt.spec.ts')).toBe(false);
    });

    it('fails closed on namespace, side-effect, empty, dynamic, require, and vitest mock consumers', async () => {
        const graph = createFixtureGraph({
            files: {
                'src/leafA.ts': 'export const a = 1;\n',
                'src/leafB.ts': 'export const b = 2;\n',
                'src/barrel.ts': "export { a } from './leafA';\nexport { b } from './leafB';\n",
                'src/nsConsumer.spec.ts': "import * as ns from './barrel';\nvoid ns;\n",
                'src/sideEffect.spec.ts': "import './barrel';\n",
                'src/emptyImport.spec.ts': "import {} from './barrel';\n",
                'src/dynamicLiteral.spec.ts': "import { b } from './barrel';\nvoid b;\nvoid import('./barrel');\n",
                'src/dynamicVar.spec.ts': [
                    "import { b } from './barrel';",
                    "const p = './barrel';",
                    'void b;',
                    'void import(p);',
                    '',
                ].join('\n'),
                'src/requireCall.spec.ts': [
                    "import { b } from './barrel';",
                    'void b;',
                    "const mod = require('./barrel');",
                    'void mod;',
                    '',
                ].join('\n'),
                'src/viMock.spec.ts': "import { b } from './barrel';\nvi.mock('./barrel', () => ({ b }));\n",
                'src/viDoMock.spec.ts': "import { b } from './barrel';\nvi.doMock('./barrel', () => ({ b }));\n",
                'src/viImportActual.spec.ts': [
                    "import { b } from './barrel';",
                    'void b;',
                    "void vi.importActual('./barrel');",
                    '',
                ].join('\n'),
                'src/pruned.spec.ts': "import { b } from './barrel';\nvoid b;\n",
            },
            importers: {
                'src/leafA.ts': ['src/barrel.ts'],
                'src/leafB.ts': ['src/barrel.ts'],
                'src/barrel.ts': [
                    'src/nsConsumer.spec.ts',
                    'src/sideEffect.spec.ts',
                    'src/emptyImport.spec.ts',
                    'src/dynamicLiteral.spec.ts',
                    'src/dynamicVar.spec.ts',
                    'src/requireCall.spec.ts',
                    'src/viMock.spec.ts',
                    'src/viDoMock.spec.ts',
                    'src/viImportActual.spec.ts',
                    'src/pruned.spec.ts',
                ],
            },
        });

        const affected = await propagateSymbolAwareAffectedFiles(['src/leafA.ts'], graph);
        for (const expectedRetained of [
            'src/nsConsumer.spec.ts',
            'src/sideEffect.spec.ts',
            'src/emptyImport.spec.ts',
            'src/dynamicLiteral.spec.ts',
            'src/dynamicVar.spec.ts',
            'src/requireCall.spec.ts',
            'src/viMock.spec.ts',
            'src/viDoMock.spec.ts',
            'src/viImportActual.spec.ts',
        ]) {
            expect(affected.has(expectedRetained)).toBe(true);
        }
        expect(affected.has('src/pruned.spec.ts')).toBe(false);
    });

    it('fails closed on non-pure barrels, edits, deletions, bad syntax, unresolved, and vite edges', async () => {
        const nonPureGraph = createFixtureGraph({
            files: {
                'src/leafA.ts': 'export const a = 1;\n',
                'src/leafB.ts': 'export const b = 2;\n',
                'src/barrel.ts': [
                    'const init = 1;',
                    'console.log(init);',
                    "export { a } from './leafA';",
                    "export { b } from './leafB';",
                    '',
                ].join('\n'),
                'src/specB.spec.ts': "import { b } from './barrel';\nvoid b;\n",
            },
            importers: {
                'src/leafA.ts': ['src/barrel.ts'],
                'src/barrel.ts': ['src/specB.spec.ts'],
            },
        });
        expect((await propagateSymbolAwareAffectedFiles(['src/leafA.ts'], nonPureGraph)).has('src/specB.spec.ts')).toBe(
            true
        );

        const pureBarrelGraph = createFixtureGraph({
            files: {
                'src/leafA.ts': 'export const a = 1;\n',
                'src/leafB.ts': 'export const b = 2;\n',
                'src/barrel.ts': "export { a } from './leafA';\nexport { b } from './leafB';\n",
                'src/specB.spec.ts': "import { b } from './barrel';\nvoid b;\n",
            },
            importers: {
                'src/leafA.ts': ['src/barrel.ts'],
                'src/barrel.ts': ['src/specB.spec.ts'],
            },
        });
        expect(
            (await propagateSymbolAwareAffectedFiles(['src/barrel.ts'], pureBarrelGraph)).has('src/specB.spec.ts')
        ).toBe(true);

        const deletedBarrelGraph = createFixtureGraph({
            files: {
                'src/barrel.ts': undefined,
                'src/specB.spec.ts': "import { b } from './barrel';\nvoid b;\n",
            },
            importers: { 'src/barrel.ts': ['src/specB.spec.ts'] },
        });
        expect(
            (await propagateSymbolAwareAffectedFiles(['src/barrel.ts'], deletedBarrelGraph)).has('src/specB.spec.ts')
        ).toBe(true);

        const badSyntaxBarrelGraph = createFixtureGraph({
            files: {
                'src/leafA.ts': 'export const a = 1;\n',
                'src/leafB.ts': 'export const b = 2;\n',
                'src/barrel.ts': "export { a } from './leafA';\nexport { b } from './leafB';\ntype Broken = ;\n",
                'src/specB.spec.ts': "import { b } from './barrel';\nvoid b;\n",
            },
            importers: {
                'src/leafA.ts': ['src/barrel.ts'],
                'src/barrel.ts': ['src/specB.spec.ts'],
            },
        });
        expect(
            (await propagateSymbolAwareAffectedFiles(['src/leafA.ts'], badSyntaxBarrelGraph)).has('src/specB.spec.ts')
        ).toBe(true);

        const badSyntaxConsumerGraph = createFixtureGraph({
            files: {
                'src/leafA.ts': 'export const a = 1;\n',
                'src/leafB.ts': 'export const b = 2;\n',
                'src/barrel.ts': "export { a } from './leafA';\nexport { b } from './leafB';\n",
                'src/specB.spec.ts': "import { b } from './barrel';\nconst broken = ;\n",
            },
            importers: {
                'src/leafA.ts': ['src/barrel.ts'],
                'src/barrel.ts': ['src/specB.spec.ts'],
            },
        });
        expect(
            (await propagateSymbolAwareAffectedFiles(['src/leafA.ts'], badSyntaxConsumerGraph)).has('src/specB.spec.ts')
        ).toBe(true);

        const unresolvedBarrelGraph = createFixtureGraph({
            files: {
                'src/leafA.ts': 'export const a = 1;\n',
                'src/leafB.ts': 'export const b = 2;\n',
                'src/barrel.ts': "export { a } from './leafA';\nexport { b } from './missing';\n",
                'src/specB.spec.ts': "import { b } from './barrel';\nvoid b;\n",
            },
            importers: {
                'src/leafA.ts': ['src/barrel.ts'],
                'src/barrel.ts': ['src/specB.spec.ts'],
            },
        });
        expect(
            (await propagateSymbolAwareAffectedFiles(['src/leafA.ts'], unresolvedBarrelGraph)).has('src/specB.spec.ts')
        ).toBe(true);

        const viteOnlyEdgeGraph = createFixtureGraph({
            files: {
                'src/leafA.ts': 'export const a = 1;\n',
                'src/leafB.ts': 'export const b = 2;\n',
                'src/barrel.ts': "export { a } from './leafA';\nexport { b } from './leafB';\n",
                'src/specViteOnly.spec.ts': 'export const standalone = 1;\n',
            },
            importers: {
                'src/leafA.ts': ['src/barrel.ts'],
                'src/barrel.ts': ['src/specViteOnly.spec.ts'],
            },
        });
        expect(
            (await propagateSymbolAwareAffectedFiles(['src/leafA.ts'], viteOnlyEdgeGraph)).has(
                'src/specViteOnly.spec.ts'
            )
        ).toBe(true);
    });

    it('terminates on cyclic pure barrels and propagates only dirty symbols', async () => {
        const graph = createFixtureGraph({
            files: {
                'src/leafA.ts': 'export const a = 1;\n',
                'src/leafB.ts': 'export const b = 2;\n',
                'src/barrelA.ts': "export { a } from './barrelB';\nexport { b } from './leafB';\n",
                'src/barrelB.ts': "export { a } from './leafA';\nexport { b } from './barrelA';\n",
                'src/specA.spec.ts': "import { a } from './barrelA';\nvoid a;\n",
                'src/specB.spec.ts': "import { b } from './barrelB';\nvoid b;\n",
            },
            importers: {
                'src/leafA.ts': ['src/barrelB.ts'],
                'src/leafB.ts': ['src/barrelA.ts'],
                'src/barrelA.ts': ['src/barrelB.ts', 'src/specA.spec.ts'],
                'src/barrelB.ts': ['src/barrelA.ts', 'src/specB.spec.ts'],
            },
        });

        const affected = await propagateSymbolAwareAffectedFiles(['src/leafA.ts'], graph);
        expect(affected.has('src/specA.spec.ts')).toBe(true);
        expect(affected.has('src/specB.spec.ts')).toBe(false);
    });

    it('propagates through non-barrel intermediate modules while pruning unaffected intermediates', async () => {
        const graph = createFixtureGraph({
            files: {
                'src/leafA.ts': 'export const a = 1;\n',
                'src/leafB.ts': 'export const b = 2;\n',
                'src/barrel.ts': "export { a } from './leafA';\nexport { b } from './leafB';\n",
                'src/intermediateA.ts': "import { a } from './barrel';\nexport const wrappedA = a + 1;\n",
                'src/intermediateB.ts': "import { b } from './barrel';\nexport const wrappedB = b + 1;\n",
                'src/specTransitiveA.spec.ts': "import { wrappedA } from './intermediateA';\nvoid wrappedA;\n",
                'src/specTransitiveB.spec.ts': "import { wrappedB } from './intermediateB';\nvoid wrappedB;\n",
            },
            importers: {
                'src/leafA.ts': ['src/barrel.ts'],
                'src/leafB.ts': ['src/barrel.ts'],
                'src/barrel.ts': ['src/intermediateA.ts', 'src/intermediateB.ts'],
                'src/intermediateA.ts': ['src/specTransitiveA.spec.ts'],
                'src/intermediateB.ts': ['src/specTransitiveB.spec.ts'],
            },
        });

        const affected = await propagateSymbolAwareAffectedFiles(['src/leafA.ts'], graph);
        expect(affected.has('src/specTransitiveA.spec.ts')).toBe(true);
        expect(affected.has('src/specTransitiveB.spec.ts')).toBe(false);
    });

    it('fails closed on query imports, CommonJS import-equals, empty re-exports, and globalThis.vi', async () => {
        const graph = createFixtureGraph({
            files: {
                'src/leafA.ts': 'export const a = 1;\n',
                'src/leafB.ts': 'export const b = 2;\n',
                'src/barrel.ts': "export { a } from './leafA';\nexport { b } from './leafB';\n",
                'src/queryConsumer.spec.ts': "import W from './barrel?worker';\nvoid W;\n",
                'src/importEquals.spec.ts': [
                    "import barrel = require('./barrel');",
                    "import { b } from './barrel';",
                    'void barrel;',
                    'void b;',
                    '',
                ].join('\n'),
                'src/globalVi.spec.ts':
                    "import { b } from './barrel';\n(globalThis.vi.mock)('./barrel', () => ({ b }));\n",
            },
            importers: {
                'src/leafA.ts': ['src/barrel.ts'],
                'src/leafB.ts': ['src/barrel.ts'],
                'src/barrel.ts': ['src/queryConsumer.spec.ts', 'src/importEquals.spec.ts', 'src/globalVi.spec.ts'],
            },
        });

        const affected = await propagateSymbolAwareAffectedFiles(['src/leafA.ts'], graph);
        expect(affected.has('src/queryConsumer.spec.ts')).toBe(true);
        expect(affected.has('src/importEquals.spec.ts')).toBe(true);
        expect(affected.has('src/globalVi.spec.ts')).toBe(true);

        const emptyExportBarrelGraph = createFixtureGraph({
            files: {
                'src/leafA.ts': 'export const a = 1;\n',
                'src/leafB.ts': 'export const b = 2;\n',
                'src/barrel.ts': [
                    "export { a } from './leafA';",
                    "export { b } from './leafB';",
                    "export {} from './leafB';",
                    '',
                ].join('\n'),
                'src/specA.spec.ts': "import { a } from './barrel';\nvoid a;\n",
                'src/specB.spec.ts': "import { b } from './barrel';\nvoid b;\n",
            },
            importers: {
                'src/leafA.ts': ['src/barrel.ts'],
                'src/barrel.ts': ['src/specA.spec.ts', 'src/specB.spec.ts'],
            },
        });
        expect(
            (await propagateSymbolAwareAffectedFiles(['src/leafA.ts'], emptyExportBarrelGraph)).has('src/specB.spec.ts')
        ).toBe(true);
    });

    it('detects dynamic/opaque barrel references without static imports', async () => {
        const graph = createFixtureGraph({
            files: {
                'src/barrel.ts': 'export const a = 1;\n',
                'src/other.ts': 'export const c = 3;\n',
                'src/specDynamicOnly.spec.ts': "void vi.importActual('./barrel');\n",
                'src/specGlobalDynamic.spec.ts': "void (globalThis.vitest.importMock)('./barrel');\n",
                'src/specUnrelated.spec.ts': "import { c } from './other';\nvoid c;\n",
            },
            importers: {},
        });

        const dirty = new Set(['src/barrel.ts']);
        await expect(hasDynamicOrOpaqueReferenceToAny('src/specDynamicOnly.spec.ts', dirty, graph)).resolves.toBe(true);
        await expect(hasDynamicOrOpaqueReferenceToAny('src/specGlobalDynamic.spec.ts', dirty, graph)).resolves.toBe(
            true
        );
        await expect(hasDynamicOrOpaqueReferenceToAny('src/specUnrelated.spec.ts', dirty, graph)).resolves.toBe(false);
    });
});
