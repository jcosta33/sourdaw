// @vitest-environment node

/**
 * Guard: no spec mocks a contract barrel while omitting an export its own module
 * graph imports from that barrel.
 *
 * The defect this stops: a `vi.mock` factory that lists every export by hand
 * resolves anything added to the barrel later to `undefined`. A view resolved to
 * `undefined` throws on render, so *every* test in the mocking file reds — in a
 * module the author's diff never touched.
 *
 * Falsifiable on five independent axes:
 *
 *  1. **Planted broken fixtures.** The analyzer is run against in-memory graphs
 *     that are deliberately wrong — a direct omission, a transitive one, a
 *     namespace import, the lazy `import().then()` shape, a factory whose
 *     parameter is *named* `importOriginal` but never spread — so the real-tree
 *     verdict below can never be reached by an extraction that has gone blind.
 *  2. **Planted correct fixtures.** The same analyzer must stay silent on a spread
 *     factory, on a spread through a local binding, on a mocked-out consumer and
 *     on a non-barrel module, so the check is not simply reporting everything.
 *  3. **Zero-derivation cases.** A resolver that resolves nothing and a reader that
 *     reads nothing both produce zero violations; the counts assert that this is
 *     distinguishable from a clean tree, which is the difference between failing
 *     closed and failing open.
 *  4. **The exemption mechanism.** A row in `exemptions` mutes only the key names
 *     it lists for its (spec, barrel) pair — not the whole pair. A planted fixture
 *     proves a name outside the row still violates, and `staleExemptions` proves a
 *     row whose listed keys the graph walk stops needing is reported rather than
 *     left to quietly outlive the debt it was written for.
 *  5. **Real-tree mutation.** A real-tree factory spreads its barrel and also
 *     names every export its consuming view uses, so dropping only the spread
 *     leaves every consumed name covered and the case stays green. Dropping the
 *     spread *and* one of those names — keeping the `async (importOriginal) =>`
 *     signature, which is the shape a textual check cannot tell from a real
 *     spread — makes the real-tree case red, naming the missing export and its
 *     consumer.
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';

import { loadConfigFromFile, resolveConfig, transformWithOxc } from 'vite';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import {
    allBarrelKinds,
    analyzeSpecs,
    gatedBarrelKinds,
    parseCliArgs,
    readFileFacts,
    resolveSpecifier,
    scanRepository,
    type ExemptionRow,
    type FileFacts,
} from '../checkBarrelMockCoverage';
import { recordVitestProgress } from '../vitestProgressDiagnostics';

const repoRoot = join(import.meta.dirname, '../..');
const sourceRoot = join(repoRoot, 'src');

it('runs the scanner checks in Node without DOM globals', () => {
    expect(process.versions.node).toBeTruthy();
    expect(typeof window).toBe('undefined');
    expect(typeof document).toBe('undefined');
});

function buildFixture(files: Record<string, string>): {
    specPaths: string[];
    readFacts: (path: string) => FileFacts | null;
    fileExists: (path: string) => boolean;
} {
    const absolute = new Map<string, string>();
    for (const [relativePath, contents] of Object.entries(files)) {
        absolute.set(join(repoRoot, relativePath), contents);
    }
    return {
        specPaths: [...absolute.keys()].filter((path) => path.endsWith('.spec.tsx')),
        readFacts: (path) => {
            const contents = absolute.get(path);
            if (contents === undefined) {
                return null;
            }
            return readFileFacts(path, contents);
        },
        fileExists: (path) => absolute.has(path),
    };
}

type Fixture = ReturnType<typeof buildFixture>;

function violationsOf(fixture: Fixture): ReturnType<typeof analyzeSpecs>['violations'] {
    return analyzeSpecs(fixture).violations;
}

const barrel = 'src/modules/Widgets/presentations/views/index.ts';
const barrelSpecifier = '#/modules/Widgets/presentations/views';
const secondBarrel = 'src/modules/Gadgets/presentations/views/index.ts';
const secondBarrelSpecifier = '#/modules/Gadgets/presentations/views';

describe('checkBarrelMockCoverage — planted broken fixtures', () => {
    it('reports the export the consumer imports and the exhaustive factory omits', () => {
        const fixture = buildFixture({
            [barrel]: "export { Alpha } from './Alpha';\nexport { Beta } from './Beta';\n",
            'src/modules/Host/presentations/views/HostPanel.tsx': `import { Alpha, Beta } from '${barrelSpecifier}';\nexport const HostPanel = () => [Alpha, Beta];\n`,
            'src/modules/Host/presentations/views/__tests__/HostPanel.spec.tsx': `vi.mock('${barrelSpecifier}', () => ({ Alpha: () => null }));\nimport { HostPanel } from '../HostPanel';\n`,
        });

        const violations = violationsOf(fixture);

        expect(
            violations.map((violation) => ({
                barrel: violation.barrel,
                line: violation.line,
                missing: violation.missing,
                usedBy: violation.usedBy,
            }))
        ).toEqual([
            {
                barrel: barrelSpecifier,
                line: 1,
                missing: ['Beta'],
                usedBy: join(repoRoot, 'src/modules/Host/presentations/views/HostPanel.tsx'),
            },
        ]);
    });

    it('follows the graph past the file under test — the import that breaks is rarely in the spec', () => {
        const fixture = buildFixture({
            [barrel]: "export { Alpha } from './Alpha';\nexport { Beta } from './Beta';\n",
            'src/modules/Host/presentations/views/DeepChild.tsx': `import { Beta } from '${barrelSpecifier}';\nexport const DeepChild = () => Beta;\n`,
            'src/modules/Host/presentations/views/HostPanel.tsx': `import { Alpha } from '${barrelSpecifier}';\nimport { DeepChild } from './DeepChild';\nexport const HostPanel = () => [Alpha, DeepChild];\n`,
            'src/modules/Host/presentations/views/__tests__/HostPanel.spec.tsx': `vi.mock('${barrelSpecifier}', () => ({ Alpha: () => null }));\nimport { HostPanel } from '../HostPanel';\n`,
        });

        const violations = violationsOf(fixture);

        expect(violations.map((violation) => [violation.missing, violation.usedBy])).toEqual([
            [['Beta'], join(repoRoot, 'src/modules/Host/presentations/views/DeepChild.tsx')],
        ]);
    });

    it('treats a namespace import of a mocked barrel as requiring the whole surface', () => {
        const fixture = buildFixture({
            [barrel]: "export { Alpha } from './Alpha';\n",
            'src/modules/Host/presentations/views/HostPanel.tsx': `import * as views from '${barrelSpecifier}';\nexport const HostPanel = () => views;\n`,
            'src/modules/Host/presentations/views/__tests__/HostPanel.spec.tsx': `vi.mock('${barrelSpecifier}', () => ({ Alpha: () => null }));\nimport { HostPanel } from '../HostPanel';\n`,
        });

        expect(violationsOf(fixture).map((violation) => violation.missing)).toEqual([['* (namespace import)']]);
    });

    it('sees the lazy-panel shape: import(barrel).then((m) => ({ default: m.View }))', () => {
        const fixture = buildFixture({
            [barrel]: "export { Alpha } from './Alpha';\nexport { Beta } from './Beta';\n",
            'src/modules/Host/presentations/views/HostPanel.tsx': `export const Lazy = () => import('${barrelSpecifier}').then((m) => ({ default: m.Beta }));\n`,
            'src/modules/Host/presentations/views/__tests__/HostPanel.spec.tsx': `vi.mock('${barrelSpecifier}', () => ({ Alpha: () => null }));\nimport { Lazy } from '../HostPanel';\n`,
        });

        expect(violationsOf(fixture).map((violation) => violation.missing)).toEqual([['Beta']]);
    });

    it('collapses multiple violations for the same (spec, barrel) pair into one sorted summary line', () => {
        const fixture = buildFixture({
            [barrel]:
                "export { Alpha } from './Alpha';\nexport { Beta } from './Beta';\nexport { Gamma } from './Gamma';\nexport { Delta } from './Delta';\n",
            'src/modules/Host/presentations/views/ConsumerA.tsx': `import { Beta, Gamma } from '${barrelSpecifier}';\nexport const ConsumerA = () => [Beta, Gamma];\n`,
            'src/modules/Host/presentations/views/ConsumerB.tsx': `import { Beta, Delta } from '${barrelSpecifier}';\nexport const ConsumerB = () => [Beta, Delta];\n`,
            'src/modules/Host/presentations/views/HostPanel.tsx':
                "import { ConsumerA } from './ConsumerA';\nimport { ConsumerB } from './ConsumerB';\nexport const HostPanel = () => [ConsumerA, ConsumerB];\n",
            'src/modules/Host/presentations/views/__tests__/HostPanel.spec.tsx': `vi.mock('${barrelSpecifier}', () => ({ Alpha: () => null }));\nimport { HostPanel } from '../HostPanel';\n`,
        });

        const result = analyzeSpecs(fixture);

        expect(result.violations).toHaveLength(2);
        expect(describeViolations(result, (candidate) => candidate === barrelSpecifier)).toEqual([
            `modules/Host/presentations/views/__tests__/HostPanel.spec.tsx: ${barrelSpecifier} (3 missing: Beta, Delta, Gamma)`,
        ]);

        const cleanResult = analyzeSpecs(
            buildFixture({
                [barrel]: "export { Alpha } from './Alpha';\n",
                'src/modules/Host/presentations/views/HostPanel.tsx': `import { Alpha } from '${barrelSpecifier}';\nexport const HostPanel = () => Alpha;\n`,
                'src/modules/Host/presentations/views/__tests__/HostPanel.spec.tsx': `vi.mock('${barrelSpecifier}', () => ({ Alpha: () => null }));\nimport { HostPanel } from '../HostPanel';\n`,
            })
        );
        expect(describeViolations(cleanResult, () => true)).toEqual([]);
    });
});

describe('checkBarrelMockCoverage — Vite-erased type-only module edges', () => {
    const projectConfig = loadConfigFromFile(
        { command: 'serve', mode: 'test' },
        join(repoRoot, 'vite.config.ts'),
        repoRoot
    ).then((loaded) => {
        if (!loaded) {
            throw new Error('Unable to load the project Vite config for the transform oracle');
        }
        return resolveConfig(loaded.config, 'serve');
    });

    async function executeTransformedModule(source: string): Promise<void> {
        const transformed = await transformWithOxc(
            source,
            join(repoRoot, 'src/modules/Host/presentations/views/HostPanel.tsx'),
            undefined,
            undefined,
            await projectConfig
        );
        const moduleUrl = `data:text/javascript,${encodeURIComponent(transformed.code)}`;
        await import(moduleUrl);
    }

    function typeEdgeFixture(edge: string): Fixture {
        return buildFixture({
            [barrel]: "export { Alpha } from './Alpha';\n",
            [secondBarrel]: "export { Beta } from './Beta';\n",
            'src/modules/Host/presentations/views/Bridge.ts': `import { Beta } from '${secondBarrelSpecifier}';\nexport default true;\nexport const Bridge = Beta;\n`,
            'src/modules/Host/presentations/views/HostPanel.tsx': `${edge}\nexport const HostPanel = true;\n`,
            'src/modules/Host/presentations/views/__tests__/HostPanel.spec.tsx': [
                `vi.mock('${barrelSpecifier}', () => ({ Alpha: true }));`,
                `vi.mock('${secondBarrelSpecifier}', () => ({ Gamma: true }));`,
                "import { HostPanel } from '../HostPanel';",
                '',
            ].join('\n'),
        });
    }

    it.each([
        ['an all-inline type import', "import { type PreviewHandle } from './Bridge';"],
        ['an all-inline type re-export', "export { type PreviewHandle } from './Bridge';"],
    ])('%s is erased and does not make its downstream mock key reachable', async (_label, edge) => {
        const marker = `__barrel_inline_type_${crypto.randomUUID().replaceAll('-', '')}`;
        const downstreamUrl = `data:text/javascript,${encodeURIComponent(`globalThis.${marker} = true; export const Beta = true;`)}`;
        const bridgeSource = `import { Beta } from ${JSON.stringify(downstreamUrl)}; globalThis.${marker}Bridge = Beta; export default true; export const Bridge = Beta;`;
        const bridgeUrl = `data:text/javascript,${encodeURIComponent(bridgeSource)}`;
        const runtimeEdge = edge.replace("'./Bridge'", JSON.stringify(bridgeUrl));

        await executeTransformedModule(`${runtimeEdge}\nexport const HostPanel = true;`);

        expect(Reflect.get(globalThis, marker)).toBeUndefined();
        expect(violationsOf(typeEdgeFixture(edge))).toEqual([]);
    });

    it.each([
        [
            'a mixed value and inline type import',
            "import { type PreviewHandle, Bridge } from './Bridge';",
            'void Bridge;',
        ],
        [
            'a default import alongside inline type bindings',
            "import Bridge, { type PreviewHandle } from './Bridge';",
            'void Bridge;',
        ],
        ['a mixed value and inline type re-export', "export { type PreviewHandle, Bridge } from './Bridge';", ''],
        ['an explicit empty import', "import {} from './Bridge';", ''],
        ['a bare side-effect import', "import './Bridge';", ''],
        ['an explicit empty re-export', "export {} from './Bridge';", ''],
    ])('%s retains module evaluation and its downstream missing key', async (_label, edge, valueUse) => {
        const marker = `__barrel_runtime_edge_${crypto.randomUUID().replaceAll('-', '')}`;
        const downstreamUrl = `data:text/javascript,${encodeURIComponent(`globalThis.${marker} = true; export const Beta = true;`)}`;
        const bridgeSource = `import { Beta } from ${JSON.stringify(downstreamUrl)}; globalThis.${marker}Bridge = Beta; export default true; export const Bridge = Beta;`;
        const bridgeUrl = `data:text/javascript,${encodeURIComponent(bridgeSource)}`;
        const runtimeEdge = edge.replace("'./Bridge'", JSON.stringify(bridgeUrl));

        await executeTransformedModule(`${runtimeEdge}\n${valueUse}\nexport const HostPanel = true;`);

        expect(Reflect.get(globalThis, marker)).toBe(true);
        expect(violationsOf(typeEdgeFixture(edge))).toEqual([
            expect.objectContaining({ barrel: secondBarrelSpecifier, missing: ['Beta'] }),
        ]);
    });
});

describe('checkBarrelMockCoverage — planted correct fixtures', () => {
    it('stays silent when the factory spreads importOriginal', () => {
        const fixture = buildFixture({
            [barrel]: "export { Alpha } from './Alpha';\nexport { Beta } from './Beta';\n",
            'src/modules/Host/presentations/views/HostPanel.tsx': `import { Alpha, Beta } from '${barrelSpecifier}';\nexport const HostPanel = () => [Alpha, Beta];\n`,
            'src/modules/Host/presentations/views/__tests__/HostPanel.spec.tsx': `vi.mock('${barrelSpecifier}', async (importOriginal) => ({ ...(await importOriginal()), Alpha: () => null }));\nimport { HostPanel } from '../HostPanel';\n`,
        });

        expect(violationsOf(fixture)).toEqual([]);
    });

    it('stays silent when the only consumer of the omitted export is itself mocked out', () => {
        const fixture = buildFixture({
            [barrel]: "export { Alpha } from './Alpha';\nexport { Beta } from './Beta';\n",
            'src/modules/Host/presentations/views/DeepChild.tsx': `import { Beta } from '${barrelSpecifier}';\nexport const DeepChild = () => Beta;\n`,
            'src/modules/Host/presentations/views/HostPanel.tsx': `import { Alpha } from '${barrelSpecifier}';\nimport { DeepChild } from './DeepChild';\nexport const HostPanel = () => [Alpha, DeepChild];\n`,
            'src/modules/Host/presentations/views/__tests__/HostPanel.spec.tsx': `vi.mock('${barrelSpecifier}', () => ({ Alpha: () => null }));\nvi.mock('../DeepChild', () => ({ DeepChild: () => null }));\nimport { HostPanel } from '../HostPanel';\n`,
        });

        expect(violationsOf(fixture)).toEqual([]);
    });

    it('ignores mocks of modules that are not contract barrels', () => {
        const fixture = buildFixture({
            'src/utils/Widgets/helpers.ts': 'export const alpha = () => 1;\nexport const beta = () => 2;\n',
            'src/modules/Host/presentations/views/HostPanel.tsx':
                "import { alpha, beta } from '#/utils/Widgets/helpers';\nexport const HostPanel = () => [alpha, beta];\n",
            'src/modules/Host/presentations/views/__tests__/HostPanel.spec.tsx':
                "vi.mock('#/utils/Widgets/helpers', () => ({ alpha: () => 1 }));\nimport { HostPanel } from '../HostPanel';\n",
        });

        expect(violationsOf(fixture)).toEqual([]);
    });
});

describe('checkBarrelMockCoverage — a spread mock does not hide the rest of the file', () => {
    // The inversion this file exists to prevent: a spread factory *loads* the real
    // module, so its imports run. Cutting spread-mocked modules out of the graph
    // made applying the repair to one barrel shrink the gate's view of every other
    // barrel in the same spec — the more of the fix you applied, the less it saw.
    const twoBarrelFixture = buildFixture({
        [barrel]: "export { Alpha } from './Alpha';\n",
        [secondBarrel]: "export { Gamma } from './Gamma';\nexport { Delta } from './Delta';\n",
        'src/modules/Widgets/presentations/views/Alpha.tsx': `import { Delta } from '${secondBarrelSpecifier}';\nexport const Alpha = () => Delta;\n`,
        'src/modules/Host/presentations/views/HostPanel.tsx': `import { Alpha } from '${barrelSpecifier}';\nexport const HostPanel = () => Alpha;\n`,
        'src/modules/Host/presentations/views/__tests__/HostPanel.spec.tsx': [
            `vi.mock('${barrelSpecifier}', async (importOriginal) => ({ ...(await importOriginal()), Alpha: () => null }));`,
            `vi.mock('${secondBarrelSpecifier}', () => ({ Gamma: () => null }));`,
            "import { HostPanel } from '../HostPanel';",
            '',
        ].join('\n'),
    });

    it('reaches a second barrel only through the spread-mocked one', () => {
        expect(violationsOf(twoBarrelFixture).map((violation) => [violation.barrel, violation.missing])).toEqual([
            [secondBarrelSpecifier, ['Delta']],
        ]);
    });

    it('walks the spread-mocked module itself rather than treating it as absent', () => {
        expect(analyzeSpecs(twoBarrelFixture).graphNodeCount).toBeGreaterThan(2);
    });
});

describe('checkBarrelMockCoverage — a non-spread factory that loads the real module opens its real graph', () => {
    // Awaiting `importOriginal` (or calling `vi.importActual`) without spreading
    // still makes vitest evaluate the real module, so the real graph's own imports
    // from a second non-spread mock are demanded at collection ("No export defined
    // on the mock") — while the walk, stopping at the mocked boundary, saw none of it.
    function importActualFixture(secondBarrelFactorySource: string): Fixture {
        return buildFixture({
            [barrel]: "export { Alpha } from './Alpha';\n",
            [secondBarrel]: "export { Gamma } from './Gamma';\nexport { Delta } from './Delta';\n",
            'src/modules/Widgets/presentations/views/Alpha.tsx': `import { Delta } from '${secondBarrelSpecifier}';\nexport const Alpha = () => Delta;\n`,
            'src/modules/Host/presentations/views/HostPanel.tsx': `import { Alpha } from '${barrelSpecifier}';\nexport const HostPanel = () => Alpha;\n`,
            'src/modules/Host/presentations/views/__tests__/HostPanel.spec.tsx': [
                `vi.mock('${barrelSpecifier}', async () => { const actual = await vi.importActual('${barrelSpecifier}'); return { Alpha: actual.Alpha }; });`,
                `vi.mock('${secondBarrelSpecifier}', ${secondBarrelFactorySource});`,
                "import { HostPanel } from '../HostPanel';",
                '',
            ].join('\n'),
        });
    }

    it('demands through the real graph what vitest demands at collection', () => {
        expect(
            violationsOf(importActualFixture('() => ({ Gamma: () => null })')).map((violation) => [
                violation.barrel,
                violation.missing,
                violation.usedBy,
            ])
        ).toEqual([
            [secondBarrelSpecifier, ['Delta'], join(repoRoot, 'src/modules/Widgets/presentations/views/Alpha.tsx')],
        ]);
    });

    it('stays silent once the second factory provides the key — the compliant twin', () => {
        expect(violationsOf(importActualFixture('() => ({ Gamma: () => null, Delta: () => null })'))).toEqual([]);
    });

    it('sees the importOriginal-parameter form awaited without a spread too', () => {
        // A factory that awaits `importOriginal` without spreading it: the signature
        // carries `importOriginal` and awaits it, but the returned object is hand-written.
        const fixture = buildFixture({
            [barrel]: "export { Alpha } from './Alpha';\n",
            [secondBarrel]: "export { Gamma } from './Gamma';\nexport { Delta } from './Delta';\n",
            'src/modules/Widgets/presentations/views/Alpha.tsx': `import { Delta } from '${secondBarrelSpecifier}';\nexport const Alpha = () => Delta;\n`,
            'src/modules/Host/presentations/views/HostPanel.tsx': `import { Alpha } from '${barrelSpecifier}';\nexport const HostPanel = () => Alpha;\n`,
            'src/modules/Host/presentations/views/__tests__/HostPanel.spec.tsx': [
                `vi.mock('${barrelSpecifier}', async (importOriginal) => { const actual = await importOriginal(); return { Alpha: actual.Alpha }; });`,
                `vi.mock('${secondBarrelSpecifier}', () => ({ Gamma: () => null }));`,
                "import { HostPanel } from '../HostPanel';",
                '',
            ].join('\n'),
        });

        expect(violationsOf(fixture).map((violation) => [violation.barrel, violation.missing])).toEqual([
            [secondBarrelSpecifier, ['Delta']],
        ]);
    });

    it('keeps a factory whose importOriginal parameter is declared but never called cut from the graph', () => {
        // Declaring the parameter loads nothing; this boundary keeps the traversal
        // from opening every mock that merely carries the signature.
        const fixture = buildFixture({
            [barrel]: "export { Alpha } from './Alpha';\n",
            [secondBarrel]: "export { Gamma } from './Gamma';\nexport { Delta } from './Delta';\n",
            'src/modules/Widgets/presentations/views/Alpha.tsx': `import { Delta } from '${secondBarrelSpecifier}';\nexport const Alpha = () => Delta;\n`,
            'src/modules/Host/presentations/views/HostPanel.tsx': `import { Alpha } from '${barrelSpecifier}';\nexport const HostPanel = () => Alpha;\n`,
            'src/modules/Host/presentations/views/__tests__/HostPanel.spec.tsx': [
                `vi.mock('${barrelSpecifier}', async (importOriginal) => ({ Alpha: () => null }));`,
                `vi.mock('${secondBarrelSpecifier}', () => ({ Gamma: () => null }));`,
                "import { HostPanel } from '../HostPanel';",
                '',
            ].join('\n'),
        });

        expect(violationsOf(fixture)).toEqual([]);
    });
});

describe('checkBarrelMockCoverage — spread detection is structural, not textual', () => {
    function factoryFixture(factorySource: string): Fixture {
        return buildFixture({
            [barrel]: "export { Alpha } from './Alpha';\nexport { Beta } from './Beta';\n",
            'src/modules/Host/presentations/views/HostPanel.tsx': `import { Alpha, Beta } from '${barrelSpecifier}';\nexport const HostPanel = () => [Alpha, Beta];\n`,
            'src/modules/Host/presentations/views/__tests__/HostPanel.spec.tsx': `vi.mock('${barrelSpecifier}', ${factorySource});\nimport { HostPanel } from '../HostPanel';\n`,
        });
    }

    it('rejects a parameter named importOriginal that is never spread', () => {
        // The whole corrected signature minus the one line that does the work.
        expect(violationsOf(factoryFixture('async (importOriginal) => ({ Alpha: () => null })')).length).toBe(1);
    });

    it('rejects the word importOriginal in a comment', () => {
        expect(violationsOf(factoryFixture('() => ({ /* importOriginal */ Alpha: () => null })')).length).toBe(1);
    });

    it('accepts the original spread through a local binding', () => {
        expect(
            violationsOf(
                factoryFixture(
                    'async (importOriginal) => { const actual = await importOriginal(); return { ...actual, Alpha: () => null }; }'
                )
            )
        ).toEqual([]);
    });
});

describe('checkBarrelMockCoverage — the forms vitest itself accepts', () => {
    function mockCallFixture(mockCall: string): Fixture {
        return buildFixture({
            [barrel]: "export { Alpha } from './Alpha';\nexport { Beta } from './Beta';\n",
            'src/modules/Host/presentations/views/HostPanel.tsx': `import { Alpha, Beta } from '${barrelSpecifier}';\nexport const HostPanel = () => [Alpha, Beta];\n`,
            'src/modules/Host/presentations/views/__tests__/HostPanel.spec.tsx': `${mockCall}\nimport { HostPanel } from '../HostPanel';\n`,
        });
    }

    it('sees vi.mock(import(barrel), factory) — the form the runtime error recommends', () => {
        expect(
            violationsOf(mockCallFixture(`vi.mock(import('${barrelSpecifier}'), () => ({ Alpha: () => null }));`)).map(
                (violation) => violation.missing
            )
        ).toEqual([['Beta']]);
    });

    it('sees vi.doMock', () => {
        expect(
            violationsOf(mockCallFixture(`vi.doMock('${barrelSpecifier}', () => ({ Alpha: () => null }));`)).map(
                (violation) => violation.missing
            )
        ).toEqual([['Beta']]);
    });
});

describe('checkBarrelMockCoverage — the analysis cannot pass by deriving nothing', () => {
    const workingFixture = buildFixture({
        [barrel]: "export { Alpha } from './Alpha';\nexport { Beta } from './Beta';\n",
        'src/modules/Host/presentations/views/HostPanel.tsx': `import { Alpha, Beta } from '${barrelSpecifier}';\nexport const HostPanel = () => [Alpha, Beta];\n`,
        'src/modules/Host/presentations/views/__tests__/HostPanel.spec.tsx': `vi.mock('${barrelSpecifier}', () => ({ Alpha: () => null }));\nimport { HostPanel } from '../HostPanel';\n`,
    });

    it('uses the supplied resolver for mock declarations and graph imports', () => {
        const resolveModule = vi.fn(resolveSpecifier);
        const fileExists = vi.fn(workingFixture.fileExists);

        expect(analyzeSpecs({ ...workingFixture, fileExists, resolveModule })).toEqual(analyzeSpecs(workingFixture));
        expect(resolveModule.mock.calls).toContainEqual([
            barrelSpecifier,
            join(repoRoot, 'src/modules/Host/presentations/views/__tests__'),
            fileExists,
        ]);
        expect(resolveModule.mock.calls).toContainEqual([
            barrelSpecifier,
            join(repoRoot, 'src/modules/Host/presentations/views'),
            fileExists,
        ]);
        expect(fileExists).toHaveBeenCalledWith(join(repoRoot, barrel));
    });

    it('a resolver that resolves nothing reports zero violations and zero derivation', () => {
        const blind = analyzeSpecs({ ...workingFixture, fileExists: () => false });

        expect({ violations: blind.violations.length, resolved: blind.resolvedMockCount }).toEqual({
            violations: 0,
            resolved: 0,
        });
        expect(analyzeSpecs(workingFixture).resolvedMockCount).toBe(1);
    });

    it('a reader that reads nothing reports zero violations and zero analysed specs', () => {
        const blind = analyzeSpecs({ ...workingFixture, readFacts: () => null });

        expect({ violations: blind.violations.length, analyzed: blind.analyzedSpecCount }).toEqual({
            violations: 0,
            analyzed: 0,
        });
        expect(analyzeSpecs(workingFixture).analyzedSpecCount).toBe(1);
    });

    it('a spec whose mocks the parser cannot see is reported, not silently skipped', () => {
        // An unclosed JSX element swallows everything after it as JSX text, so the
        // parser returns a tree with zero mock calls and never throws. That shape can
        // hide most of a file's mock calls; the extraction failure is what catches it.
        const brokenFixture = buildFixture({
            [barrel]: "export { Alpha } from './Alpha';\n",
            'src/modules/Host/presentations/views/__tests__/HostPanel.spec.tsx': `const broken = <div>\nvi.mock('${barrelSpecifier}', () => ({ Alpha: () => null }));\n`,
        });
        const brokenPath = join(repoRoot, 'src/modules/Host/presentations/views/__tests__/HostPanel.spec.tsx');

        expect(analyzeSpecs(brokenFixture).extractionFailures).toEqual([brokenPath]);
        expect(
            readFileFacts(brokenPath, `vi.mock('${barrelSpecifier}', () => ({ Alpha: () => null }));\n`).mocks
        ).toHaveLength(1);
    });
});

describe('checkBarrelMockCoverage — the exemption mechanism', () => {
    // A row in `exemptions` must mute only the key names it lists, not the whole
    // (spec, barrel) pair: otherwise a missing name the row's `reason` never
    // mentioned goes invisible. These tests plant that shape: three names missing,
    // one row naming only one of them.
    const exemptSpecPath = 'src/modules/Host/presentations/views/__tests__/HostPanel.spec.tsx';

    function threeMissingKeysFixture(): Fixture {
        return buildFixture({
            [barrel]:
                "export { Alpha } from './Alpha';\nexport { Beta } from './Beta';\nexport { Gamma } from './Gamma';\n",
            'src/modules/Host/presentations/views/HostPanel.tsx': `import { Alpha, Beta, Gamma } from '${barrelSpecifier}';\nexport const HostPanel = () => [Alpha, Beta, Gamma];\n`,
            [exemptSpecPath]: `vi.mock('${barrelSpecifier}', () => ({ Alpha: () => null }));\nimport { HostPanel } from '../HostPanel';\n`,
        });
    }

    it('gates a newly required useCases export without unmuting exempted debt', () => {
        const useCasesBarrel = '#/modules/Host/useCases';
        const useCasesSpec = 'src/modules/Consumer/__tests__/consumer.spec.tsx';
        const row: ExemptionRow = {
            spec: useCasesSpec,
            barrel: useCasesBarrel,
            missingKeys: ['LegacyDebt'],
            reason: 'test',
        };
        const buildUseCasesFixture = (requiredNames: string): Fixture =>
            buildFixture({
                'src/modules/Host/useCases/index.ts':
                    "export { FreshExport } from './FreshExport';\nexport { LegacyDebt } from './LegacyDebt';\n",
                'src/modules/Consumer/consumer.ts': `import { ${requiredNames} } from '${useCasesBarrel}';\nexport const consumer = [${requiredNames}];\n`,
                [useCasesSpec]: `vi.mock('${useCasesBarrel}', () => ({}));\nimport { consumer } from '../consumer';\n`,
            });

        const drifted = analyzeSpecs({
            ...buildUseCasesFixture('LegacyDebt, FreshExport'),
            exemptions: [row],
        });
        const clean = analyzeSpecs({
            ...buildUseCasesFixture('LegacyDebt'),
            exemptions: [row],
        });

        expect(drifted.violations.map((violation) => violation.missing)).toEqual([['FreshExport']]);
        expect(drifted.staleExemptions).toEqual([]);
        expect(clean.violations).toEqual([]);
        expect(clean.staleExemptions).toEqual([]);
    });

    it('mutes only the key names a row lists — an unnamed missing key still violates', () => {
        const fixture = threeMissingKeysFixture();
        const rows: ExemptionRow[] = [
            { spec: exemptSpecPath, barrel: barrelSpecifier, missingKeys: ['Beta'], reason: 'test' },
        ];

        const result = analyzeSpecs({ ...fixture, exemptions: rows });

        // Beta is muted; Gamma is not named by the row and still reports, the property
        // pair-level muting lacked.
        expect(result.violations.map((violation) => violation.missing)).toEqual([['Gamma']]);
        expect(result.staleExemptions).toEqual([]);
    });

    it('without the row, both unnamed keys violate — proves the row is doing the muting, not something else', () => {
        const fixture = threeMissingKeysFixture();

        const result = analyzeSpecs({ ...fixture, exemptions: [] });

        expect(result.violations.map((violation) => violation.missing)).toEqual([['Beta', 'Gamma']]);
    });

    it('reports a row that names a key the graph walk never found missing', () => {
        const fixture = threeMissingKeysFixture();
        const rows: ExemptionRow[] = [
            {
                spec: exemptSpecPath,
                barrel: barrelSpecifier,
                missingKeys: ['Beta', 'Gamma', 'NeverMissing'],
                reason: 'test',
            },
        ];

        const result = analyzeSpecs({ ...fixture, exemptions: rows });

        expect(result.violations).toEqual([]);
        expect(result.staleExemptions).toEqual([
            { spec: exemptSpecPath, barrel: barrelSpecifier, unusedKeys: ['NeverMissing'] },
        ]);
    });

    it('reports a row whose (spec, barrel) pair never matched this run — the repair to delete', () => {
        const fixture = threeMissingKeysFixture();
        const deadBarrel = '#/modules/Nonexistent/presentations/views';
        const rows: ExemptionRow[] = [
            { spec: exemptSpecPath, barrel: deadBarrel, missingKeys: ['Beta'], reason: 'test' },
        ];

        const result = analyzeSpecs({ ...fixture, exemptions: rows });

        expect(result.staleExemptions).toEqual([{ spec: exemptSpecPath, barrel: deadBarrel, unusedKeys: ['Beta'] }]);
    });
});

describe('checkBarrelMockCoverage — resolution work is local to one analysis', () => {
    const stores = '#/modules/Widgets/stores';
    const storesPath = 'src/modules/Widgets/stores/index.ts';
    const consumer = 'src/modules/Host/consumer.ts';
    const specDirectory = 'src/modules/Host/__tests__';
    const viewsDirectory = 'src/modules/Widgets/presentations/views';

    function computationKeys(resolveModule: ReturnType<typeof vi.fn<typeof resolveSpecifier>>): string[][] {
        return resolveModule.mock.calls.map(([specifier, directory]) => [directory, specifier]).toSorted();
    }

    it('computes shared mock and graph resolutions once while preserving each spec verdict', () => {
        const cut = `${specDirectory}/cut.spec.tsx`;
        const load = `${specDirectory}/load.spec.tsx`;
        const spread = `${specDirectory}/spread.spec.tsx`;
        const fixture = buildFixture({
            [storesPath]: 'export const StoreNamed = 1;',
            [barrel]: `import { StoreNamed } from '${stores}';\nimport * as allStores from '${stores}';\nexport const Widget = [StoreNamed, allStores];`,
            [consumer]: [
                `import { Widget, MissingWidget } from '${barrelSpecifier}';`,
                `import { StoreNamed } from '${stores}';`,
                "import './absent';",
                "import 'external-package';",
            ].join('\n'),
            [cut]: `vi.mock('${barrelSpecifier}', () => ({ Widget: 1 }));\nvi.mock('${stores}', () => ({}));\nimport '../consumer';`,
            [load]: `vi.mock('${barrelSpecifier}', async (original) => { await original(); return { Widget: 1 }; });\nvi.mock('${stores}', () => ({}));\nimport '../consumer';`,
            [spread]: `vi.mock('${barrelSpecifier}', async (original) => ({ ...await original() }));\nvi.mock('${stores}', () => ({}));\nimport '../consumer';`,
        });
        const resolveModule = vi.fn(resolveSpecifier);
        const fileExists = vi.fn(fixture.fileExists);
        const result = analyzeSpecs({
            ...fixture,
            fileExists,
            resolveModule,
            exemptions: [
                { spec: cut, barrel: stores, missingKeys: ['StoreNamed', 'Unused'], reason: 'fixture' },
                { spec: load, barrel: barrelSpecifier, missingKeys: ['MissingWidget'], reason: 'fixture' },
            ],
        });
        const violation = (spec: string, barrel: string, line: number, usedBy: string, missing: string[]) => ({
            spec: join(repoRoot, spec),
            barrel,
            line,
            usedBy: join(repoRoot, usedBy),
            missing,
        });

        expect(result).toEqual({
            violations: [
                violation(cut, barrelSpecifier, 1, consumer, ['MissingWidget']),
                violation(load, stores, 2, consumer, ['StoreNamed']),
                violation(load, stores, 2, barrel, ['* (namespace import)', 'StoreNamed']),
                violation(spread, stores, 2, consumer, ['StoreNamed']),
                violation(spread, stores, 2, barrel, ['* (namespace import)', 'StoreNamed']),
            ],
            extractionFailures: [],
            parsedMockCount: 6,
            resolvedMockCount: 6,
            analyzedSpecCount: 3,
            graphNodeCount: 8,
            staleExemptions: [{ spec: cut, barrel: stores, unusedKeys: ['Unused'] }],
            matchedBarrelKindCounts: { 'presentations/views': 2, stores: 3 },
        });
        expect(computationKeys(resolveModule)).toEqual(
            [
                [join(repoRoot, specDirectory), barrelSpecifier],
                [join(repoRoot, specDirectory), stores],
                [join(repoRoot, specDirectory), '../consumer'],
                [join(repoRoot, 'src/modules/Host'), barrelSpecifier],
                [join(repoRoot, 'src/modules/Host'), stores],
                [join(repoRoot, 'src/modules/Host'), './absent'],
                [join(repoRoot, 'src/modules/Host'), 'external-package'],
                [join(repoRoot, viewsDirectory), stores],
            ].toSorted()
        );
        expect(fileExists.mock.calls.filter(([path]) => path === join(repoRoot, 'src/modules/Host/absent.ts'))).toEqual(
            [[join(repoRoot, 'src/modules/Host/absent.ts')]]
        );
        expect(resolveModule.mock.results.filter(({ value }) => value === null)).toHaveLength(2);
        expect(resolveModule.mock.results.filter(({ value }) => value === join(repoRoot, barrel))).toHaveLength(2);

        expect(analyzeSpecs({ ...fixture, barrelKinds: ['presentations/views'], exemptions: [] })).toEqual({
            violations: [
                violation(cut, barrelSpecifier, 1, consumer, ['MissingWidget']),
                violation(load, barrelSpecifier, 1, consumer, ['MissingWidget']),
            ],
            extractionFailures: [],
            parsedMockCount: 6,
            resolvedMockCount: 6,
            analyzedSpecCount: 2,
            graphNodeCount: 5,
            staleExemptions: [],
            matchedBarrelKindCounts: { 'presentations/views': 2 },
        });
        expect(analyzeSpecs({ ...fixture, barrelKinds: ['stores'], exemptions: [] })).toEqual({
            ...result,
            violations: [
                violation(cut, stores, 2, consumer, ['StoreNamed']),
                violation(load, stores, 2, consumer, ['StoreNamed']),
                violation(load, stores, 2, barrel, ['* (namespace import)', 'StoreNamed']),
                violation(spread, stores, 2, consumer, ['StoreNamed']),
                violation(spread, stores, 2, barrel, ['* (namespace import)', 'StoreNamed']),
            ],
            staleExemptions: [],
            matchedBarrelKindCounts: { stores: 3 },
        });
    });

    it('keeps identical relative specifiers in different importer directories independent', () => {
        const files: Record<string, string> = { [storesPath]: 'export const Alpha = 1; export const Beta = 2;' };
        for (const [directory, name] of [
            ['One', 'Alpha'],
            ['Two', 'Beta'],
        ]) {
            files[`src/modules/${directory}/__tests__/consumer.spec.tsx`] =
                `vi.mock('${stores}', () => ({}));\nimport '../consumer';`;
            files[`src/modules/${directory}/consumer.ts`] = `import { ${name} } from '${stores}';`;
        }
        const resolveModule = vi.fn(resolveSpecifier);
        const result = analyzeSpecs({ ...buildFixture(files), resolveModule, exemptions: [] });

        expect(result.violations.map(({ missing, usedBy }) => ({ missing, usedBy }))).toEqual([
            { missing: ['Alpha'], usedBy: join(repoRoot, 'src/modules/One/consumer.ts') },
            { missing: ['Beta'], usedBy: join(repoRoot, 'src/modules/Two/consumer.ts') },
        ]);
        expect(result.graphNodeCount).toBe(4);
        expect(computationKeys(resolveModule)).toEqual(
            ['One', 'Two']
                .flatMap((directory) => [
                    [join(repoRoot, `src/modules/${directory}/__tests__`), stores],
                    [join(repoRoot, `src/modules/${directory}/__tests__`), '../consumer'],
                    [join(repoRoot, `src/modules/${directory}`), stores],
                ])
                .toSorted()
        );
    });

    it('recomputes prior hits and misses after files change between independent analyses', () => {
        const spec = `${specDirectory}/fresh.spec.tsx`;
        const common = {
            [storesPath]: 'export const Existing = 1; export const Fresh = 2; export const Added = 3;',
            [spec]: `vi.mock('${stores}', () => ({}));\nimport '../consumer';\nimport '../late';`,
        };
        let fixture = buildFixture({
            ...common,
            [consumer]: `import { Existing } from '${stores}';\nimport './late';`,
        });
        const resolveModule = vi.fn(resolveSpecifier);
        const fileExists = vi.fn((path: string) => fixture.fileExists(path));
        const input = {
            specPaths: fixture.specPaths,
            readFacts: (path: string) => fixture.readFacts(path),
            fileExists,
            resolveModule,
            exemptions: [],
        };
        const first = analyzeSpecs(input);
        expect(first.violations.map(({ missing, usedBy }) => ({ missing, usedBy }))).toEqual([
            { missing: ['Existing'], usedBy: join(repoRoot, consumer) },
        ]);
        expect(first.graphNodeCount).toBe(2);
        expect(computationKeys(resolveModule)).toEqual(
            [
                [join(repoRoot, specDirectory), stores],
                [join(repoRoot, specDirectory), '../consumer'],
                [join(repoRoot, specDirectory), '../late'],
                [join(repoRoot, 'src/modules/Host'), stores],
                [join(repoRoot, 'src/modules/Host'), './late'],
            ].toSorted()
        );
        expect(resolveModule.mock.results.map(({ value }) => value)).toEqual([
            join(repoRoot, storesPath),
            join(repoRoot, consumer),
            null,
            join(repoRoot, storesPath),
            null,
        ]);

        fixture = buildFixture({
            ...common,
            'src/modules/Host/consumer/index.ts': `import { Fresh } from '${stores}';\nimport '../late';`,
            'src/modules/Host/late.ts': `import { Added } from '${stores}';`,
        });
        resolveModule.mockClear();
        fileExists.mockClear();
        const second = analyzeSpecs(input);
        expect(second.violations.map(({ missing, usedBy }) => ({ missing, usedBy }))).toEqual([
            { missing: ['Added'], usedBy: join(repoRoot, 'src/modules/Host/late.ts') },
            { missing: ['Fresh'], usedBy: join(repoRoot, 'src/modules/Host/consumer/index.ts') },
        ]);
        expect(second.graphNodeCount).toBe(3);
        expect(computationKeys(resolveModule)).toEqual(
            [
                [join(repoRoot, specDirectory), stores],
                [join(repoRoot, specDirectory), '../consumer'],
                [join(repoRoot, specDirectory), '../late'],
                [join(repoRoot, 'src/modules/Host/consumer'), stores],
                [join(repoRoot, 'src/modules/Host/consumer'), '../late'],
                [join(repoRoot, 'src/modules/Host'), stores],
            ].toSorted()
        );
        expect(resolveModule.mock.results.map(({ value }) => value)).toEqual([
            join(repoRoot, storesPath),
            join(repoRoot, 'src/modules/Host/consumer/index.ts'),
            join(repoRoot, 'src/modules/Host/late.ts'),
            join(repoRoot, storesPath),
            join(repoRoot, storesPath),
            join(repoRoot, 'src/modules/Host/late.ts'),
        ]);
        expect(fileExists).toHaveBeenCalledWith(join(repoRoot, 'src/modules/Host/consumer/index.ts'));
        expect(fileExists).toHaveBeenCalledWith(join(repoRoot, 'src/modules/Host/late.ts'));
    });
});

type RealTreeScan = ReturnType<typeof scanRepository>;

/** A barrel's kind is the contract-folder suffix it ends with. No kind is a
 * suffix of another, so the suffix test partitions the violations exactly. */
function kindOf(barrel: string): string | undefined {
    return allBarrelKinds.find((kind) => barrel.endsWith(`/${kind}`));
}

function describeViolations(
    result: Pick<RealTreeScan, 'violations'>,
    predicate: (barrel: string) => boolean
): string[] {
    const missingByPair = new Map<string, Set<string>>();
    for (const violation of result.violations) {
        if (!predicate(violation.barrel)) {
            continue;
        }
        const pair = `${violation.spec.replace(`${sourceRoot}/`, '')}: ${violation.barrel}`;
        let names = missingByPair.get(pair);
        if (!names) {
            names = new Set<string>();
            missingByPair.set(pair, names);
        }
        for (const name of violation.missing) {
            names.add(name);
        }
    }
    return [...missingByPair.entries()]
        .sort(([left], [right]) => {
            if (left < right) {
                return -1;
            }
            if (left > right) {
                return 1;
            }
            return 0;
        })
        .map(([pair, names]) => {
            const sortedNames = [...names].sort();
            return `${pair} (${String(sortedNames.length)} missing: ${sortedNames.join(', ')})`;
        });
}

/**
 * Floors, not pins: they separate "clean" from "measured nothing", and they sit far
 * below the real tree so ordinary work never moves them. Break `fileExists`,
 * `readFacts`, the parser or the glob and one of these is 0 — which is also what a
 * clean tree looks like on the violation list alone.
 */
function expectDerivedEnough(result: RealTreeScan): void {
    expect(result.analyzedSpecCount).toBeGreaterThanOrEqual(5);
    expect(result.resolvedMockCount).toBeGreaterThanOrEqual(50);
    expect(result.graphNodeCount).toBeGreaterThanOrEqual(500);
}

/**
 * Scanning the real tree costs seconds. Three `it` bodies each running their own
 * scan blew vitest's 5s default while the analysis they were waiting on was clean.
 * One scan per barrel-kind set, hoisted, with a timeout sized to the work instead
 * of to a single-kind scan.
 */
it('owns and removes a standalone CLI journal after successful help', () => {
    const directory = mkdtempSync(join(tmpdir(), 'sourdaw-scan-cli-'));
    try {
        const env: NodeJS.ProcessEnv = { ...process.env, SOURDAW_VITEST_DIAGNOSTICS_DIR: directory };
        delete env.SOURDAW_VITEST_PROGRESS;
        const result = spawnSync(process.execPath, [join(repoRoot, 'scripts/checkBarrelMockCoverage.ts'), '--help'], {
            cwd: repoRoot,
            encoding: 'utf8',
            env,
        });
        expect(result.status).toBe(0);
        expect(result.stderr).toContain('barrel scan progress:');
        expect(readdirSync(directory)).toEqual([]);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

it('calls an injected progress observer before synchronous analysis can block', () => {
    const directory = mkdtempSync(join(tmpdir(), 'sourdaw-scan-progress-'));
    const path = join(directory, 'progress');
    const stages: string[] = [];
    try {
        expect(() =>
            scanRepository(undefined, undefined, (stage) => {
                stages.push(stage);
                writeFileSync(path, stages.join('\n'));
                if (stage === 'gated-analysis-begin') {
                    throw new Error('blocked analysis');
                }
            })
        ).toThrow('blocked analysis');
        expect(readFileSync(path, 'utf8')).toBe('gated-traversal-begin\ngated-traversal-end\ngated-analysis-begin');
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

it('writes the production scan journal through the default progress observer', () => {
    const directory = mkdtempSync(join(tmpdir(), 'sourdaw-scan-default-'));
    const previous = process.env.SOURDAW_VITEST_PROGRESS;
    process.env.SOURDAW_VITEST_PROGRESS = directory;
    try {
        const before = process.hrtime.bigint();
        const result = scanRepository();
        const after = process.hrtime.bigint();
        const record = JSON.parse(readFileSync(join(directory, 'scan.json'), 'utf8')) as {
            event: string;
            detail: string;
            pid: number;
            monotonicNs: string;
        };
        expect(record).toMatchObject({ event: 'scan', detail: 'gated-analysis-end', pid: process.pid });
        const recordedAt = BigInt(record.monotonicNs);
        expect(recordedAt).toBeGreaterThanOrEqual(before);
        expect(recordedAt).toBeLessThanOrEqual(after);
        expect(result.specCount).toBeGreaterThan(0);
        expectDerivedEnough(result);
    } finally {
        if (previous === undefined) {
            delete process.env.SOURDAW_VITEST_PROGRESS;
        } else {
            process.env.SOURDAW_VITEST_PROGRESS = previous;
        }
        rmSync(directory, { recursive: true, force: true });
    }
}, 120_000);

describe('checkBarrelMockCoverage — the real tree', () => {
    let gated: RealTreeScan;
    let everyKind: RealTreeScan;

    beforeAll(() => {
        const hookStart = process.hrtime.bigint();
        const hookCpu = process.cpuUsage();
        const configuredWorkers = process.env.VITEST_MAX_WORKERS;
        const workerLimit =
            configuredWorkers && /^[1-9]\d{0,3}$/.test(configuredWorkers) ? Number(configuredWorkers) : null;
        let sequence = 0;

        function observeScan(invocation: 'gated' | 'all', kinds?: ReadonlyArray<string>): RealTreeScan {
            let phaseStart = process.hrtime.bigint();
            let phaseCpu = process.cpuUsage();
            function record(stage: string, result?: RealTreeScan): void {
                const now = process.hrtime.bigint();
                const cpu = process.cpuUsage();
                if (result === undefined) {
                    recordVitestProgress('scan', stage);
                }
                const row = {
                    event: 'barrel-scan-hook',
                    invocation,
                    stage,
                    sequence: ++sequence,
                    pid: process.pid,
                    monotonicNs: now.toString(),
                    phaseWallMs: Number(now - phaseStart) / 1e6,
                    totalWallMs: Number(now - hookStart) / 1e6,
                    phaseCpuUs: { user: cpu.user - phaseCpu.user, system: cpu.system - phaseCpu.system },
                    totalCpuUs: { user: cpu.user - hookCpu.user, system: cpu.system - hookCpu.system },
                    maxRssKiB: process.resourceUsage().maxRSS,
                    node: process.version,
                    platform: process.platform,
                    arch: process.arch,
                    workerLimit,
                };
                if (result !== undefined) {
                    Object.assign(row, {
                        specCount: result.specCount,
                        analyzedSpecCount: result.analyzedSpecCount,
                        parsedMockCount: result.parsedMockCount,
                        resolvedMockCount: result.resolvedMockCount,
                        graphNodeCount: result.graphNodeCount,
                        matchedBarrelKindCounts: result.matchedBarrelKindCounts,
                        violationCount: result.violations.length,
                        extractionFailureCount: result.extractionFailures.length,
                        staleExemptionCount: result.staleExemptions.length,
                    });
                }
                console.log(JSON.stringify(row));
                phaseStart = process.hrtime.bigint();
                phaseCpu = process.cpuUsage();
            }
            const result = scanRepository(kinds, undefined, (stage) => record(stage));
            record('returned', result);
            return result;
        }

        gated = observeScan('gated');
        everyKind = observeScan('all', allBarrelKinds);
    }, 120_000);

    // One claim per gated kind, named for that kind, reading only that kind's
    // violations. `scanRepository()` scans every gated kind at once, so a single
    // combined assertion would report a `stores` regression under a test named for
    // another kind — the name has to keep meaning what it says.
    //
    // "No violations" is only a coverage claim when something was analysed. For
    // every gated kind other than `events` that population must be nonzero — an
    // empty gate proves nothing. `events` is the deliberate exception: no spec
    // mocks an `events` contract barrel today, so its population is zero and its
    // claim is a pre-commitment, not a measurement. Asserting that zero explicitly
    // means the day it stops being zero this test starts failing until someone
    // rereads `gatedBarrelKinds`' doc comment, instead of the per-kind claim
    // quietly starting to mean something it never used to.
    it.each(gatedBarrelKinds)('has no %s barrel mock that omits an export its graph imports', (kind) => {
        expect(describeViolations(gated, (barrel) => kindOf(barrel) === kind)).toEqual([]);
        if (kind === 'events') {
            expect(gated.matchedBarrelKindCounts.events ?? 0).toBe(0);
        } else {
            expect(gated.matchedBarrelKindCounts[kind] ?? 0).toBeGreaterThan(0);
        }
    });

    // The scope contract behind those names. The `it.each` above auto-adds a claim
    // for any newly gated kind — no edit needed there. This literal list is the
    // opposite: it names every currently gated kind by hand, so both widening and
    // narrowing the gate require editing this line. That is deliberate — e.g.
    // narrowing away a kind would otherwise delete the claim this
    // whole file exists to make, silently, with nothing forcing a second look.
    it('claims every barrel kind the gate blocks on', () => {
        expect([...gatedBarrelKinds].toSorted()).toEqual([
            'events',
            'ports',
            'presentations/views',
            'stores',
            'useCases',
        ]);
    });

    it('derived enough to have a verdict — no spec parses, resolves or walks to nothing', () => {
        expect(gated.extractionFailures).toEqual([]);
        expectDerivedEnough(gated);
    });

    // Every row in `exemptions` must still match live debt: its (spec, barrel)
    // pair still gets mocked exhaustively without a spread, and every key it
    // lists is still one the graph walk finds missing. A repaired spec — the
    // named keys stubbed or the mock spread — stops feeding `seenKeys` for its
    // row, and `staleExemptions` reports it rather than letting the row linger
    // as debt bookkeeping for debt that no longer exists. This is also the
    // real-tree half of the exemption mechanism's own coverage: the planted
    // fixture above proves a row mutes only its named keys, this proves the
    // real rows are not doing that against nothing.
    it('carries no stale exemption row — every row still matches live debt', () => {
        expect(gated.staleExemptions).toEqual([]);
    });

    /**
     * `--all` and the default gate now cover the same five contract-barrel kinds.
     * Keeping both scans equivalent proves the CLI widening flag cannot expose debt
     * that the enforced path misses, while the derivation floors prevent two empty
     * analyses from satisfying the comparison.
     */
    it('keeps --all equivalent to the default gate now that every kind is enforced', () => {
        expect(everyKind.violations).toEqual([]);
        expect(everyKind.staleExemptions).toEqual([]);
        expect(everyKind.extractionFailures).toEqual([]);
        expectDerivedEnough(everyKind);
        expect(everyKind.analyzedSpecCount).toBe(gated.analyzedSpecCount);
        expect(everyKind.graphNodeCount).toBe(gated.graphNodeCount);
        expect(everyKind.resolvedMockCount).toBe(gated.resolvedMockCount);
        expect(everyKind.matchedBarrelKindCounts).toEqual(gated.matchedBarrelKindCounts);
    });
});

describe('checkBarrelMockCoverage — targeted spec-list scanning', () => {
    it('parseCliArgs parses --specs, --specs=, repeated flags, and --all/--help', () => {
        expect(parseCliArgs([])).toEqual({
            help: false,
            scanAll: false,
            specs: undefined,
            error: undefined,
        });
        expect(parseCliArgs(['--help'])).toEqual({
            help: true,
            scanAll: false,
            specs: undefined,
            error: undefined,
        });
        expect(parseCliArgs(['-h'])).toEqual({
            help: true,
            scanAll: false,
            specs: undefined,
            error: undefined,
        });
        expect(parseCliArgs(['--specs', 'a.spec.ts,b.spec.ts'])).toEqual({
            help: false,
            scanAll: false,
            specs: ['a.spec.ts', 'b.spec.ts'],
            error: undefined,
        });
        expect(parseCliArgs(['--specs=c.spec.ts'])).toEqual({
            help: false,
            scanAll: false,
            specs: ['c.spec.ts'],
            error: undefined,
        });
        expect(parseCliArgs(['--all', '--specs', 'a.spec.ts, b.spec.ts', '--specs=c.spec.ts'])).toEqual({
            help: false,
            scanAll: true,
            specs: ['a.spec.ts', 'b.spec.ts', 'c.spec.ts'],
            error: undefined,
        });
    });

    it('parseCliArgs returns an error for missing, empty, or unknown --specs arguments', () => {
        for (const badArgv of [
            ['--specs'],
            ['--specs', '--all'],
            ['--specs='],
            ['--specs', 'a.spec.ts,'],
            ['--spec', 'a.spec.ts'],
            ['--specs', 'a.spec.ts', 'b.spec.ts'],
        ]) {
            const parsed = parseCliArgs(badArgv);
            expect(parsed.help).toBe(false);
            expect(parsed.specs).toBeUndefined();
            expect(parsed.error).toEqual(expect.stringMatching(/\S/));
        }
    });

    it('scanRepository targeted scan reports only unexempted violations and ignores out-of-target exemptions', () => {
        const directory = mkdtempSync(join(tmpdir(), 'sourdaw-targeted-scan-active-'));
        try {
            const collaborationBarrel = '#/modules/Collaboration/presentations/views';
            const consumerPath = join(directory, 'Consumer.ts');
            const tempSpecPath = join(directory, 'targeted.spec.tsx');
            writeFileSync(
                consumerPath,
                `import { CollaborationPanel, PresenceOverlay } from '${collaborationBarrel}';\nexport const Consumer = [CollaborationPanel, PresenceOverlay];\n`
            );
            writeFileSync(
                tempSpecPath,
                `import { vi } from 'vitest';\nvi.mock('${collaborationBarrel}', () => ({}));\nimport { Consumer } from './Consumer';\nexport { Consumer };\n`
            );
            const tempRelPath = relative(repoRoot, tempSpecPath).split(sep).join('/');
            const customExemptions: ExemptionRow[] = [
                {
                    spec: tempRelPath,
                    barrel: collaborationBarrel,
                    missingKeys: ['CollaborationPanel'],
                    reason: 'in-target active exemption',
                },
                {
                    spec: 'src/modules/Unrelated/presentations/views/__tests__/Unrelated.spec.tsx',
                    barrel: collaborationBarrel,
                    missingKeys: ['PresenceOverlay'],
                    reason: 'out-of-target exemption',
                },
            ];

            const result = scanRepository(gatedBarrelKinds, customExemptions, () => undefined, [
                tempSpecPath,
                tempSpecPath,
            ]);

            expect(result.specCount).toBe(1);
            expect(result.staleExemptions).toEqual([]);
            expect(result.violations.map((v) => ({ barrel: v.barrel, missing: v.missing, usedBy: v.usedBy }))).toEqual([
                {
                    barrel: collaborationBarrel,
                    missing: ['PresenceOverlay'],
                    usedBy: consumerPath,
                },
            ]);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it('scanRepository deduplicates targetSpecPaths and scopes exemptions to the target set', () => {
        const directory = mkdtempSync(join(tmpdir(), 'sourdaw-targeted-scan-'));
        try {
            const tempSpecPath = join(directory, 'targeted.spec.ts');
            writeFileSync(
                tempSpecPath,
                "import { expect, it } from 'vitest';\nit('clean', () => {\n    expect(1).toBe(1);\n});\n"
            );
            const tempRelPath = relative(repoRoot, tempSpecPath).split(sep).join('/');
            const customExemptions: ExemptionRow[] = [
                {
                    spec: tempRelPath,
                    barrel: barrelSpecifier,
                    missingKeys: ['Alpha'],
                    reason: 'in-target stale exemption',
                },
                {
                    spec: 'src/modules/Unrelated/presentations/views/__tests__/Unrelated.spec.tsx',
                    barrel: barrelSpecifier,
                    missingKeys: ['Beta'],
                    reason: 'out-of-target exemption',
                },
            ];

            const result = scanRepository(gatedBarrelKinds, customExemptions, () => undefined, [
                tempSpecPath,
                tempSpecPath,
            ]);

            expect(result.specCount).toBe(1);
            expect(result.violations).toEqual([]);
            expect(result.staleExemptions).toEqual([
                {
                    spec: tempRelPath,
                    barrel: barrelSpecifier,
                    unusedKeys: ['Alpha'],
                },
            ]);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it('CLI --specs scans a clean temp spec file and exits 0', () => {
        const directory = mkdtempSync(join(tmpdir(), 'sourdaw-targeted-cli-'));
        const diagnosticsDir = join(directory, 'diagnostics');
        const tempSpecPath = join(directory, 'clean.spec.ts');
        writeFileSync(
            tempSpecPath,
            "import { expect, it } from 'vitest';\nit('clean', () => {\n    expect(1).toBe(1);\n});\n"
        );
        try {
            const env: NodeJS.ProcessEnv = { ...process.env, SOURDAW_VITEST_DIAGNOSTICS_DIR: diagnosticsDir };
            delete env.SOURDAW_VITEST_PROGRESS;
            const result = spawnSync(
                process.execPath,
                [join(repoRoot, 'scripts/checkBarrelMockCoverage.ts'), '--specs', tempSpecPath],
                { cwd: repoRoot, encoding: 'utf8', env, timeout: 30_000 }
            );
            expect(result.error).toBeUndefined();
            expect(result.status).toBe(0);
            expect(result.stdout).toContain('OK');
            expect(result.stdout).toContain('of 1 spec files');
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 45_000);

    it('CLI --specs exits 1 and names a nonexistent spec path', () => {
        const diagnosticsDir = mkdtempSync(join(tmpdir(), 'sourdaw-targeted-cli-missing-'));
        const missingPath = 'src/modules/DoesNotExist/__tests__/Missing.spec.ts';
        try {
            const env: NodeJS.ProcessEnv = { ...process.env, SOURDAW_VITEST_DIAGNOSTICS_DIR: diagnosticsDir };
            delete env.SOURDAW_VITEST_PROGRESS;
            const result = spawnSync(
                process.execPath,
                [join(repoRoot, 'scripts/checkBarrelMockCoverage.ts'), '--specs', missingPath],
                { cwd: repoRoot, encoding: 'utf8', env, timeout: 30_000 }
            );
            expect(result.error).toBeUndefined();
            expect(result.status).toBe(1);
            expect(result.stderr).toContain(missingPath);
        } finally {
            rmSync(diagnosticsDir, { recursive: true, force: true });
        }
    }, 45_000);

    it('CLI --specs with no value exits 1 and reports the argument error', () => {
        const diagnosticsDir = mkdtempSync(join(tmpdir(), 'sourdaw-targeted-cli-bad-'));
        try {
            const env: NodeJS.ProcessEnv = { ...process.env, SOURDAW_VITEST_DIAGNOSTICS_DIR: diagnosticsDir };
            delete env.SOURDAW_VITEST_PROGRESS;
            const result = spawnSync(
                process.execPath,
                [join(repoRoot, 'scripts/checkBarrelMockCoverage.ts'), '--specs'],
                { cwd: repoRoot, encoding: 'utf8', env, timeout: 30_000 }
            );
            expect(result.error).toBeUndefined();
            expect(result.status).toBe(1);
            expect(result.stderr).toContain('--specs');
        } finally {
            rmSync(diagnosticsDir, { recursive: true, force: true });
        }
    }, 45_000);

    it('CLI --specs fails closed on extraction/parser failure in targeted mode', () => {
        const directory = mkdtempSync(join(tmpdir(), 'sourdaw-targeted-cli-parse-'));
        const diagnosticsDir = join(directory, 'diagnostics');
        const brokenSpecPath = join(directory, 'broken.spec.tsx');
        writeFileSync(
            brokenSpecPath,
            "const broken = <div>\nvi.mock('#/modules/Collaboration/presentations/views', () => ({}));\n"
        );
        try {
            const env: NodeJS.ProcessEnv = { ...process.env, SOURDAW_VITEST_DIAGNOSTICS_DIR: diagnosticsDir };
            delete env.SOURDAW_VITEST_PROGRESS;
            const result = spawnSync(
                process.execPath,
                [join(repoRoot, 'scripts/checkBarrelMockCoverage.ts'), '--specs', brokenSpecPath],
                { cwd: repoRoot, encoding: 'utf8', env, timeout: 30_000 }
            );
            expect(result.error).toBeUndefined();
            expect(result.status).toBe(1);
            expect(result.stderr).toContain('parser');
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 45_000);

    it('CLI --specs exits 1 and names a directory path instead of a file', () => {
        const directory = mkdtempSync(join(tmpdir(), 'sourdaw-targeted-cli-dir-'));
        const diagnosticsDir = join(directory, 'diagnostics');
        const targetDir = join(directory, 'not-a-file');
        mkdirSync(targetDir);
        try {
            const env: NodeJS.ProcessEnv = { ...process.env, SOURDAW_VITEST_DIAGNOSTICS_DIR: diagnosticsDir };
            delete env.SOURDAW_VITEST_PROGRESS;
            const result = spawnSync(
                process.execPath,
                [join(repoRoot, 'scripts/checkBarrelMockCoverage.ts'), '--specs', targetDir],
                { cwd: repoRoot, encoding: 'utf8', env, timeout: 30_000 }
            );
            expect(result.error).toBeUndefined();
            expect(result.status).toBe(1);
            expect(result.stderr).toContain(targetDir);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 45_000);
});
