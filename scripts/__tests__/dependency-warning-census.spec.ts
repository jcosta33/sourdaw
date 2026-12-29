import { posix } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    classifyWarningRows,
    collectWarningReferences,
    judgeWarningCensus,
    parseWarningCensus,
    selectWarningReferenceSources,
    warningCensusText,
    type WarningCensusRow,
    type WarningEvidence,
    type WarningReference,
    type WarningRow,
} from '../boundaries/dependency-warning-census.mjs';
import { gateVerdict } from '../check-dependency-boundaries.mjs';

const legacyPath = 'src/legacy.ts';
const testEvidence: WarningEvidence = { file: 'src/__tests__/legacy.spec.ts', reference: 'import' };

function orphanRow(from = legacyPath): WarningRow {
    return {
        type: 'module',
        from,
        to: from,
        rule: { severity: 'warn', name: 'no-orphans' },
    };
}

function reference(overrides: Partial<WarningReference> = {}): WarningReference {
    return {
        from: 'src/use.ts',
        to: legacyPath,
        specifier: './legacy.ts',
        form: 'import',
        sourceKind: 'production',
        ...overrides,
    };
}

function censusRow(overrides: Partial<WarningCensusRow> = {}): WarningCensusRow {
    return {
        type: 'module',
        from: legacyPath,
        to: legacyPath,
        rule: { severity: 'warn', name: 'no-orphans' },
        classification: 'test-only',
        evidence: [testEvidence],
        ...overrides,
    };
}

function resolveFixtureSpecifier(specifier: string, fromRepoPath: string): string | null {
    if (specifier.startsWith('.')) {
        return posix.normalize(posix.join(posix.dirname(fromRepoPath), specifier));
    }
    if (specifier.startsWith('#/')) {
        return `src/${specifier.slice(2)}`;
    }
    return null;
}

function scanSources(sources: Record<string, string>): WarningReference[] {
    return collectWarningReferences({
        sourceFiles: Object.keys(sources),
        readSource: (repoPath) => sources[repoPath] ?? '',
        resolveSpecifier: resolveFixtureSpecifier,
    });
}

describe('classifyWarningRows', () => {
    it('classifies an orphan with no reference as truly-absent', () => {
        expect(classifyWarningRows({ warnings: [orphanRow()], references: [] })).toEqual([
            {
                type: 'module',
                from: legacyPath,
                to: legacyPath,
                rule: { severity: 'warn', name: 'no-orphans' },
                classification: 'truly-absent',
                evidence: [],
            },
        ]);
    });

    it('classifies each single-origin reference kind', () => {
        const cases: Array<[WarningReference, string]> = [
            [reference(), 'runtime'],
            [reference({ form: 'type-import' }), 'type-only'],
            [reference({ from: 'src/__tests__/legacy.spec.ts', sourceKind: 'test' }), 'test-only'],
            [reference({ from: 'src/routeTree.gen.ts', sourceKind: 'generated' }), 'generated'],
        ];

        for (const [entry, expected] of cases) {
            const [row] = classifyWarningRows({ warnings: [orphanRow()], references: [entry] });
            expect(row?.classification).toBe(expected);
        }
    });

    it('uses runtime > generated > type-only > test-only > truly-absent precedence', () => {
        const testOnly = reference({ from: 'src/__tests__/legacy.spec.ts', sourceKind: 'test' });
        const typeOnly = reference({ from: 'electron/use.ts', form: 'type-import' });
        const generated = reference({ from: 'src/routeTree.gen.ts', sourceKind: 'generated' });
        const generatedDeclaration = reference({
            from: 'src/routeTree.gen.d.ts',
            form: 'type-import',
            sourceKind: 'generated',
        });
        const generatedTest = reference({ from: 'src/routeTree.generated.spec.ts', sourceKind: 'generated' });
        const runtime = reference({ from: 'scripts/use.ts' });
        const cases: Array<[WarningReference[], string]> = [
            [[testOnly], 'test-only'],
            [[testOnly, typeOnly], 'type-only'],
            [[testOnly, typeOnly, generated], 'generated'],
            [[testOnly, typeOnly, generatedDeclaration], 'generated'],
            [[testOnly, generatedTest], 'generated'],
            [[testOnly, typeOnly, generated, runtime], 'runtime'],
        ];

        for (const [references, expected] of cases) {
            const [row] = classifyWarningRows({ warnings: [orphanRow()], references });
            expect(row?.classification).toBe(expected);
        }
    });

    it('records sorted unique file and reference evidence', () => {
        const [row] = classifyWarningRows({
            warnings: [orphanRow()],
            references: [
                reference({ from: 'scripts/z.ts', form: 'import' }),
                reference({ from: 'scripts/a.ts', form: 'require' }),
                reference({ from: 'scripts/a.ts', form: 'import' }),
                reference({ from: 'scripts/a.ts', form: 'import' }),
            ],
        });

        expect(row?.evidence).toEqual([
            { file: 'scripts/a.ts', reference: 'import' },
            { file: 'scripts/a.ts', reference: 'require' },
            { file: 'scripts/z.ts', reference: 'import' },
        ]);
    });

    it('classifies peer-dependency warnings from imports of that package in the warning file', () => {
        const rows = classifyWarningRows({
            warnings: [
                {
                    type: 'dependency',
                    from: 'src/use.ts',
                    to: 'node_modules/react/index.js',
                    unresolvedTo: 'react',
                    rule: { severity: 'warn', name: 'peer-deps-used' },
                },
            ],
            references: [
                reference({
                    from: 'src/use.ts',
                    to: null,
                    specifier: 'react',
                    form: 'import',
                    sourceKind: 'production',
                }),
            ],
        });

        expect(rows).toEqual([
            {
                type: 'dependency',
                from: 'src/use.ts',
                to: 'node_modules/react/index.js',
                rule: { severity: 'warn', name: 'peer-deps-used' },
                classification: 'runtime',
                evidence: [{ file: 'src/use.ts', reference: 'import' }],
            },
        ]);
    });

    it('matches a peer-dependency warning for a package subpath import', () => {
        const [row] = classifyWarningRows({
            warnings: [
                {
                    type: 'dependency',
                    from: 'src/use.ts',
                    to: 'node_modules/react/jsx-runtime.js',
                    unresolvedTo: 'react/jsx-runtime',
                    rule: { severity: 'warn', name: 'peer-deps-used' },
                },
            ],
            references: [
                reference({
                    from: 'src/use.ts',
                    to: null,
                    specifier: 'react/jsx-runtime',
                    form: 'import',
                    sourceKind: 'production',
                }),
            ],
        });

        expect(row).toEqual({
            type: 'dependency',
            from: 'src/use.ts',
            to: 'node_modules/react/jsx-runtime.js',
            rule: { severity: 'warn', name: 'peer-deps-used' },
            classification: 'runtime',
            evidence: [{ file: 'src/use.ts', reference: 'import' }],
        });
    });

    it('excludes another file importing the same package from classification and evidence', () => {
        const rows = classifyWarningRows({
            warnings: [
                {
                    type: 'dependency',
                    from: 'src/use.ts',
                    to: 'node_modules/react/index.js',
                    unresolvedTo: 'react',
                    rule: { severity: 'warn', name: 'peer-deps-used' },
                },
            ],
            references: [
                reference({
                    from: 'src/use.ts',
                    to: null,
                    specifier: 'react',
                    form: 'type-import',
                    sourceKind: 'production',
                }),
                reference({
                    from: 'src/other.ts',
                    to: null,
                    specifier: 'react',
                    form: 'import',
                    sourceKind: 'production',
                }),
            ],
        });

        expect(rows).toEqual([
            {
                type: 'dependency',
                from: 'src/use.ts',
                to: 'node_modules/react/index.js',
                rule: { severity: 'warn', name: 'peer-deps-used' },
                classification: 'type-only',
                evidence: [{ file: 'src/use.ts', reference: 'type-import' }],
            },
        ]);
    });

    it('rejects unsupported warning rules and duplicate warning rows', () => {
        expect(() =>
            classifyWarningRows({
                warnings: [
                    {
                        type: 'module',
                        from: legacyPath,
                        to: legacyPath,
                        rule: { severity: 'warn', name: 'no-circular' },
                    },
                ],
                references: [],
            })
        ).toThrow('Unsupported warning rule');
        expect(() => classifyWarningRows({ warnings: [orphanRow(), orphanRow()], references: [] })).toThrow(
            'Duplicate warning row'
        );
    });
});

describe('collectWarningReferences', () => {
    it('collects direct module forms and resolves each target', () => {
        const references = scanSources({
            'src/use.ts': [
                "import { a } from './legacy.ts';",
                "import type { T } from './typed.ts';",
                "export type { U } from './exported.ts';",
                "export * from './star.ts';",
                "const lazy = import('./dynamic.ts');",
                "const required = require('./required.ts');",
                "import equals = require('./equals.ts');",
                "type M = import('./type-node.ts').M;",
                "const worker = new Worker(new URL('./worker.ts', import.meta.url));",
                "import './asset.ts?url';",
                "vi.mock('./mocked.ts');",
            ].join('\n'),
        });

        expect(references).toContainEqual(
            expect.objectContaining({ from: 'src/use.ts', to: 'src/legacy.ts', form: 'import' })
        );
        expect(references).toContainEqual(
            expect.objectContaining({ from: 'src/use.ts', to: 'src/typed.ts', form: 'type-import' })
        );
        expect(references).toContainEqual(
            expect.objectContaining({ from: 'src/use.ts', to: 'src/exported.ts', form: 'type-export' })
        );
        expect(references).toContainEqual(
            expect.objectContaining({ from: 'src/use.ts', to: 'src/star.ts', form: 'export' })
        );
        expect(references).toContainEqual(
            expect.objectContaining({ from: 'src/use.ts', to: 'src/dynamic.ts', form: 'dynamic-import' })
        );
        expect(references).toContainEqual(
            expect.objectContaining({ from: 'src/use.ts', to: 'src/required.ts', form: 'require' })
        );
        expect(references).toContainEqual(
            expect.objectContaining({ from: 'src/use.ts', to: 'src/equals.ts', form: 'import-equals' })
        );
        expect(references).toContainEqual(
            expect.objectContaining({ from: 'src/use.ts', to: 'src/type-node.ts', form: 'type-import-node' })
        );
        expect(references).toContainEqual(
            expect.objectContaining({ from: 'src/use.ts', to: 'src/worker.ts', form: 'worker-url' })
        );
        expect(references).toContainEqual(
            expect.objectContaining({
                from: 'src/use.ts',
                to: 'src/asset.ts',
                specifier: './asset.ts',
                form: 'vite-query',
            })
        );
        expect(references).toContainEqual(
            expect.objectContaining({ from: 'src/use.ts', to: 'src/mocked.ts', form: 'test-mock' })
        );
    });

    it(
        'treats a mixed default and type-only named import as runtime while whole type-only forms stay type-only',
        () => {
            const references = scanSources({
                'src/mixed.ts': "import Legacy, { type T } from './legacy.ts';",
                'src/type-default.ts': "import type Legacy from './legacy.ts';",
                'src/type-named.ts': "import { type T } from './legacy.ts';",
            });
            const mixed = references.filter((entry) => entry.from === 'src/mixed.ts');
            const typeOnly = references.filter((entry) => entry.from !== 'src/mixed.ts');

            expect(mixed).toEqual([
                expect.objectContaining({
                    from: 'src/mixed.ts',
                    to: legacyPath,
                    form: 'import',
                    sourceKind: 'production',
                }),
            ]);
            const [row] = classifyWarningRows({ warnings: [orphanRow()], references: mixed });
            expect(row?.classification).toBe('runtime');
            expect(typeOnly).toEqual([
                expect.objectContaining({ from: 'src/type-default.ts', form: 'type-import' }),
                expect.objectContaining({ from: 'src/type-named.ts', form: 'type-import' }),
            ]);
        }
    );

    it('derives reference origin from test paths and generated markers', () => {
        const references = scanSources({
            'src/use.ts': "import './legacy.ts';",
            'src/__tests__/use.spec.ts': "import '../legacy.ts';",
            'tests/e2e/use.spec.ts': "import '../../src/legacy.ts';",
            'src/generated.ts': "// Generated by scripts/gen.mjs\nimport './legacy.ts';",
            'src/routeTree.gen.ts': "import './legacy.ts';",
            'src/routeTree.gen.d.ts': "import './legacy.ts';",
            'src/routeTree.gen.spec.ts': "import './legacy.ts';",
            'src/routeTree.generated.spec.ts': "import './legacy.ts';",
            'crates/daw-dsp/tests/fermenter_native_wasm_parity.mjs': "import '../../../src/legacy.ts';",
        });

        const legacyReferences = references.filter((entry) => entry.to === legacyPath);
        const origins = legacyReferences.map((entry) => [entry.from, entry.sourceKind]);

        expect(origins).toEqual([
            ['crates/daw-dsp/tests/fermenter_native_wasm_parity.mjs', 'test'],
            ['src/__tests__/use.spec.ts', 'test'],
            ['src/generated.ts', 'generated'],
            ['src/routeTree.gen.d.ts', 'generated'],
            ['src/routeTree.gen.spec.ts', 'generated'],
            ['src/routeTree.gen.ts', 'generated'],
            ['src/routeTree.generated.spec.ts', 'generated'],
            ['src/use.ts', 'production'],
            ['tests/e2e/use.spec.ts', 'test'],
        ]);
    });

    it('expands module globs, skips raw-text globs and raw imports, and keeps ?url imports', () => {
        const references = scanSources({
            'src/use.ts': [
                "import.meta.glob(['./glob/**/*.{ts,tsx}', '!./glob/skip.ts']);",
                "import.meta.glob('./glob/*.ts', { query: '?raw' });",
                "import './raw.ts?raw';",
                "import './asset.ts?url';",
            ].join('\n'),
            'src/glob/a.ts': '',
            'src/glob/nested/b.ts': '',
            'src/glob/c.tsx': '',
            'src/glob/skip.ts': '',
        });

        const globReferences = references.filter((entry) => entry.form === 'glob');
        const globTargets = globReferences.map((entry) => entry.to).sort();

        expect(globTargets).toEqual(['src/glob/a.ts', 'src/glob/c.tsx', 'src/glob/nested/b.ts']);
        expect(references.some((entry) => entry.to === 'src/raw.ts')).toBe(false);
        expect(references).toContainEqual(
            expect.objectContaining({ from: 'src/use.ts', to: 'src/asset.ts', form: 'vite-query' })
        );
    });

    it('matches module globs against every known source when parsing only candidates', () => {
        const sources: Record<string, string> = {
            'src/globber.ts': "import.meta.glob('./*.ts');",
            'src/legacy.ts': 'export const legacy = 1;',
            'src/other.ts': 'export const other = 1;',
        };
        const warnings = [orphanRow(legacyPath)];
        const candidateFiles = selectWarningReferenceSources({
            warnings,
            sourceFiles: Object.keys(sources),
            readSource: (repoPath) => sources[repoPath] ?? '',
        });

        expect(candidateFiles).toEqual(['src/globber.ts']);
        const references = collectWarningReferences({
            sourceFiles: Object.keys(sources),
            candidateFiles,
            readSource: (repoPath) => sources[repoPath] ?? '',
            resolveSpecifier: resolveFixtureSpecifier,
        });

        expect(references).toContainEqual(
            expect.objectContaining({ from: 'src/globber.ts', to: legacyPath, specifier: './*.ts', form: 'glob' })
        );
    });

    it('treats non-type import forms in declaration files as type-only evidence', () => {
        const references = scanSources({
            'src/ambient.d.ts': ["import './imported.ts';", "export { value } from './exported.ts';"].join('\n'),
        });

        expect(references).toEqual([
            expect.objectContaining({
                from: 'src/ambient.d.ts',
                to: 'src/exported.ts',
                form: 'type-export',
                sourceKind: 'production',
            }),
            expect.objectContaining({
                from: 'src/ambient.d.ts',
                to: 'src/imported.ts',
                form: 'type-import',
                sourceKind: 'production',
            }),
        ]);
    });

    it('captures handwritten worker launchers as runtime references', () => {
        const references = scanSources({ 'src/use.ts': "new Worker(new URL('./worker.ts', import.meta.url));" });

        expect(references).toEqual([
            expect.objectContaining({
                from: 'src/use.ts',
                to: 'src/worker.ts',
                form: 'worker-url',
                sourceKind: 'production',
            }),
        ]);
    });

    it('keeps package specifiers unresolved for peer-dependency evidence', () => {
        const references = scanSources({ 'src/use.ts': "import React from 'react';" });

        expect(references).toEqual([
            expect.objectContaining({
                from: 'src/use.ts',
                to: null,
                specifier: 'react',
                form: 'import',
                sourceKind: 'production',
            }),
        ]);
    });
});

describe('selectWarningReferenceSources', () => {
    it('keeps only sources that can reference a warning target or peer package', () => {
        const sources: Record<string, string> = {
            'src/target.ts': 'export const target = 1;',
            'src/consumer.ts': "import './target.ts?url';",
            'src/test-helper.ts': "import './target';",
            'src/__tests__/target.spec.ts': "import '../target';",
            'src/globber.ts': "import.meta.glob('./*.ts');",
            'src/peer-user.ts': "import 'react';",
            'src/unrelated.ts': "import './other';",
            'src/target-like.ts': "const targetLike = 1;\nconst path = 'other-target';",
        };
        const warnings: WarningRow[] = [
            orphanRow('src/target.ts'),
            {
                type: 'dependency',
                from: 'src/peer-user.ts',
                to: 'node_modules/react/index.js',
                unresolvedTo: 'react',
                rule: { severity: 'warn', name: 'peer-deps-used' },
            },
        ];
        const selected = selectWarningReferenceSources({
            warnings,
            sourceFiles: Object.keys(sources),
            readSource: (repoPath) => sources[repoPath] ?? '',
        });

        expect(selected).toEqual([
            'src/__tests__/target.spec.ts',
            'src/consumer.ts',
            'src/globber.ts',
            'src/peer-user.ts',
            'src/test-helper.ts',
        ]);
    });

    it('matches dotted target names literally', () => {
        const sources: Record<string, string> = {
            'src/routeTree.gen.ts': '',
            'src/imports.ts': "import './routeTree.gen';",
            'src/decoy.ts': "import './routeTreeXgen';",
        };
        const selected = selectWarningReferenceSources({
            warnings: [orphanRow('src/routeTree.gen.ts')],
            sourceFiles: Object.keys(sources),
            readSource: (repoPath) => sources[repoPath] ?? '',
        });

        expect(selected).toEqual(['src/imports.ts']);
    });

    it('keeps references to index modules and declaration files', () => {
        const sources: Record<string, string> = {
            'src/index.ts': 'export const app = 1;',
            'src/root-alias-user.ts': "import '#/';",
            'src/root-dot-user.ts': "import '.';",
            'src/modules/Foo/index.ts': 'export const foo = 1;',
            'src/modules/Foo/inside.ts': "import '.';",
            'src/directory-user.ts': "import './modules/Foo';",
            'src/trailing-user.ts': "import './modules/Foo/';",
            'src/alias-user.ts': "import './modules/Foo/index.ts';",
            'src/types/bar.d.ts': 'export type Bar = string;',
            'src/declaration-user.ts': "import type { Bar } from './types/bar';",
            'src/declaration-extension-user.ts': "import './types/bar.d';",
            'src/unrelated.ts': "import './modules/Other';",
        };
        const selected = selectWarningReferenceSources({
            warnings: [
                orphanRow('src/index.ts'),
                orphanRow('src/modules/Foo/index.ts'),
                orphanRow('src/types/bar.d.ts'),
            ],
            sourceFiles: Object.keys(sources),
            readSource: (repoPath) => sources[repoPath] ?? '',
        });

        expect(selected).toEqual([
            'src/alias-user.ts',
            'src/declaration-extension-user.ts',
            'src/declaration-user.ts',
            'src/directory-user.ts',
            'src/modules/Foo/inside.ts',
            'src/root-alias-user.ts',
            'src/root-dot-user.ts',
            'src/trailing-user.ts',
        ]);
    });
});

describe('judgeWarningCensus', () => {
    it('accepts an exact match', () => {
        expect(judgeWarningCensus({ current: [censusRow()], known: [censusRow()] })).toEqual({
            novel: [],
            stale: [],
            changed: [],
            ok: true,
        });
    });

    it('reports a novel row', () => {
        const current = censusRow();
        expect(judgeWarningCensus({ current: [current], known: [] })).toEqual({
            novel: [current],
            stale: [],
            changed: [],
            ok: false,
        });
    });

    it('reports a stale row', () => {
        const known = censusRow();
        expect(judgeWarningCensus({ current: [], known: [known] })).toEqual({
            novel: [],
            stale: [known],
            changed: [],
            ok: false,
        });
    });

    it('reports classification and evidence drift for the same warning', () => {
        const known = censusRow();
        const reclassified = censusRow({
            classification: 'runtime',
            evidence: [{ file: 'electron/use.ts', reference: 'import' }],
        });
        expect(judgeWarningCensus({ current: [reclassified], known: [known] })).toEqual({
            novel: [],
            stale: [],
            changed: [{ known, current: reclassified }],
            ok: false,
        });

        const newEvidence = censusRow({
            evidence: [
                { file: 'electron/use.ts', reference: 'import' },
                { file: 'src/__tests__/legacy.spec.ts', reference: 'import' },
            ],
        });
        expect(judgeWarningCensus({ current: [newEvidence], known: [known] })).toEqual({
            novel: [],
            stale: [],
            changed: [{ known, current: newEvidence }],
            ok: false,
        });
    });
});

describe('parseWarningCensus', () => {
    it('round-trips the exact text form', () => {
        const rows = [censusRow()];
        expect(parseWarningCensus(warningCensusText(rows))).toEqual(rows);
    });

    it('rejects invalid rows, evidence and duplicates', () => {
        const row = censusRow();
        expect(() => parseWarningCensus('{}')).toThrow('expected an array');
        expect(() => parseWarningCensus(JSON.stringify([{ ...row, classification: 'unknown' }]))).toThrow(
            'unsupported classification'
        );
        expect(() =>
            parseWarningCensus(JSON.stringify([{ ...row, rule: { severity: 'error', name: 'no-orphans' } }]))
        ).toThrow('severity must be warn');
        expect(() =>
            parseWarningCensus(JSON.stringify([{ ...row, rule: { severity: 'warn', name: 'no-circular' } }]))
        ).toThrow('unsupported warning rule');
        expect(() =>
            parseWarningCensus(
                JSON.stringify([{ ...row, evidence: [{ file: 'src/__tests__/legacy.spec.ts', reference: 'bogus' }] }])
            )
        ).toThrow('unsupported reference');
        expect(() => parseWarningCensus(JSON.stringify([row, row]))).toThrow('duplicate row');
        expect(() => parseWarningCensus(JSON.stringify([{ ...row, evidence: [testEvidence, testEvidence] }]))).toThrow(
            'duplicates'
        );
        expect(() =>
            parseWarningCensus(
                JSON.stringify([{ ...row, evidence: [{ file: '/tmp/legacy.spec.ts', reference: 'import' }] }])
            )
        ).toThrow('repo-relative');
        expect(() =>
            parseWarningCensus(
                JSON.stringify([
                    {
                        ...row,
                        evidence: [
                            { file: 'src/__tests__/b.spec.ts', reference: 'import' },
                            { file: 'src/__tests__/a.spec.ts', reference: 'import' },
                        ],
                    },
                ])
            )
        ).toThrow('sorted');
        expect(() => parseWarningCensus(JSON.stringify([{ ...row, disposition: 'wired' }]))).toThrow(
            'expected exactly'
        );
    });
});

it('keeps a novel error row failing while the warning is classified separately', () => {
    const error = {
        type: 'dependency',
        from: 'src/use.ts',
        to: 'src/legacy.ts',
        rule: { severity: 'error', name: 'cross-module-index-only' },
    };
    const warning = orphanRow();
    const verdict = gateVerdict('main', { summary: { violations: [error, warning] } });

    expect(verdict.novel).toEqual([error]);
    const [classified] = classifyWarningRows({ warnings: [warning], references: [] });
    expect(classified?.classification).toBe('truly-absent');
});
