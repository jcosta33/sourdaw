// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import census from '../../tests/e2e/runtimeModuleImportCensus.json';

type ImportEntry = {
    file: string;
    specifier: string;
};

type RuntimeModuleImportCensus = {
    runtimeModuleLoads: ImportEntry[];
    typeImportExpressions: ImportEntry[];
};

const root = resolve(import.meta.dirname, '../..');
const testsDir = join(root, 'tests');
const fixturePrefix = 'tests/e2e/fixtures/';
const sourceExtensions = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.mts', '.cts']);
const runtimeContractBarrel =
    /^\/src\/modules\/[^/]+\/(?:useCases|events|stores|ports|presentations\/views)(?:\/index\.ts)?$/;
const typeContractBarrel =
    /(?:^|\/)(?:src|#)\/modules\/[^/]+\/(?:useCases|events|stores|ports|presentations\/views)(?:\/index\.ts)?$/;
const modulePathPattern = /(?:^|\/)(?:src|#)\/modules\//;

function toPosixPath(filePath: string): string {
    return filePath.split('\\').join('/');
}

function compareStrings(left: string, right: string): number {
    if (left < right) {
        return -1;
    }
    if (left > right) {
        return 1;
    }
    return 0;
}

function sortEntries(entries: Map<string, ImportEntry>): ImportEntry[] {
    return [...entries.values()].sort(
        (left, right) => compareStrings(left.file, right.file) || compareStrings(left.specifier, right.specifier)
    );
}

function scriptKindFor(filePath: string): ts.ScriptKind {
    switch (extname(filePath)) {
        case '.tsx':
            return ts.ScriptKind.TSX;
        case '.jsx':
            return ts.ScriptKind.JSX;
        case '.js':
        case '.mjs':
        case '.cjs':
            return ts.ScriptKind.JS;
        default:
            return ts.ScriptKind.TS;
    }
}

function scanSource(file: string, text: string): RuntimeModuleImportCensus {
    if (!text.includes('/modules/')) {
        return { runtimeModuleLoads: [], typeImportExpressions: [] };
    }
    const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKindFor(file));
    const runtimeLoads = new Map<string, ImportEntry>();
    const typeImports = new Map<string, ImportEntry>();

    function record(target: Map<string, ImportEntry>, specifier: string): void {
        target.set(`${file}\0${specifier}`, { file, specifier });
    }

    function visit(node: ts.Node): void {
        if (ts.isImportTypeNode(node)) {
            if (ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
                const specifier = node.argument.literal.text;
                if (modulePathPattern.test(specifier) && !typeContractBarrel.test(specifier)) {
                    record(typeImports, specifier);
                }
            }
            for (const typeArg of node.typeArguments ?? []) {
                visit(typeArg);
            }
            return;
        }

        if (
            ts.isCallExpression(node) &&
            node.expression.kind === ts.SyntaxKind.ImportKeyword &&
            node.arguments.length > 0
        ) {
            const arg = node.arguments[0];
            if (arg && ts.isStringLiteralLike(arg)) {
                const specifier = arg.text;
                if (modulePathPattern.test(specifier) && !typeContractBarrel.test(specifier)) {
                    record(runtimeLoads, specifier);
                }
            } else if (arg && ts.isTemplateExpression(arg)) {
                const specifier = `${arg.head.text}...`;
                if (modulePathPattern.test(arg.head.text) && !typeContractBarrel.test(specifier)) {
                    record(runtimeLoads, specifier);
                }
            }
            ts.forEachChild(node, visit);
            return;
        }

        if (ts.isStringLiteralLike(node)) {
            const specifier = node.text;
            if (specifier.startsWith('/src/modules/') && !runtimeContractBarrel.test(specifier)) {
                record(runtimeLoads, specifier);
            }
            return;
        }

        if (ts.isTemplateExpression(node)) {
            if (node.head.text.startsWith('/src/modules/')) {
                const specifier = `${node.head.text}...`;
                if (!runtimeContractBarrel.test(specifier)) {
                    record(runtimeLoads, specifier);
                }
            }
            for (const span of node.templateSpans) {
                visit(span.expression);
            }
            return;
        }

        ts.forEachChild(node, visit);
    }

    visit(sourceFile);

    return {
        runtimeModuleLoads: sortEntries(runtimeLoads),
        typeImportExpressions: sortEntries(typeImports),
    };
}

function listTestFiles(): string[] {
    const entries = readdirSync(testsDir, { recursive: true, withFileTypes: true });
    const sourceEntries = entries.filter((entry) => entry.isFile() && sourceExtensions.has(extname(entry.name)));
    const repoPaths = sourceEntries.map((entry) => toPosixPath(relative(root, join(entry.parentPath, entry.name))));
    const nonFixturePaths = repoPaths.filter((filePath) => !filePath.startsWith(fixturePrefix));
    return nonFixturePaths.sort(compareStrings);
}

function scanRepositoryTests(): RuntimeModuleImportCensus {
    const runtimeLoads = new Map<string, ImportEntry>();
    const typeImports = new Map<string, ImportEntry>();

    for (const file of listTestFiles()) {
        const result = scanSource(file, readFileSync(join(root, file), 'utf8'));
        for (const entry of result.runtimeModuleLoads) {
            runtimeLoads.set(`${entry.file}\0${entry.specifier}`, entry);
        }
        for (const entry of result.typeImportExpressions) {
            typeImports.set(`${entry.file}\0${entry.specifier}`, entry);
        }
    }

    return {
        runtimeModuleLoads: sortEntries(runtimeLoads),
        typeImportExpressions: sortEntries(typeImports),
    };
}

function diffEntries(actual: ImportEntry[], expected: ImportEntry[]): { added: ImportEntry[]; removed: ImportEntry[] } {
    const keyOf = (entry: ImportEntry): string => `${entry.file}\0${entry.specifier}`;
    const expectedKeys = new Set(expected.map(keyOf));
    const actualKeys = new Set(actual.map(keyOf));
    return {
        added: actual.filter((entry) => !expectedKeys.has(keyOf(entry))),
        removed: expected.filter((entry) => !actualKeys.has(keyOf(entry))),
    };
}

let cachedRepositoryScan: RuntimeModuleImportCensus | undefined;

function getRepositoryScan(): RuntimeModuleImportCensus {
    cachedRepositoryScan ??= scanRepositoryTests();
    return cachedRepositoryScan;
}

describe('e2e runtime module imports census', () => {
    it('detects inline dynamic imports, URL variables, page.goto URLs, nested/backtick import() types, and relative/alias dynamic imports', () => {
        const fixture = [
            '// const commented = "/src/modules/Ignored/models/Comment.ts";',
            '/* type Ignored = typeof import("../../src/modules/Ignored/models/Comment"); */',
            "const inline = import('/src/modules/Alpha/models/Inline.ts');",
            "const assigned = '/src/modules/Beta/useCases/helper.ts';",
            "await page.goto('/src/modules/Gamma/presentations/probe.html');",
            "type Deep = typeof import('../../src/modules/Delta/models/Deep');",
            "const relDyn = await import('../../src/modules/Epsilon/useCases/run');",
            "const aliasDyn = await import('#/modules/Zeta/useCases/run');",
            'const suffix = "/secret";',
            'const tplAliasDyn = await import(`#/modules/Iota/useCases${suffix}`);',
            'const tplRelDyn = await import(`../../src/modules/Kappa/useCases${suffix}`);',
            "type Nested = import('#/modules/Ok/useCases').Box<typeof import('#/modules/Eta/models/Secret')>;",
            'type Backtick = typeof import(`../../src/modules/Theta/models/Secret`);',
            "const okRuntime = import('/src/modules/Ok/useCases/index.ts');",
            "const okRuntimeNoIndex = import('/src/modules/Ok/stores');",
            "const okAliasDyn = await import('#/modules/Ok/useCases');",
            "const okRelDyn = await import('../../src/modules/Ok/stores');",
            "type OkType = typeof import('../../src/modules/Ok/useCases');",
            "type OkAliasType = typeof import('#/modules/Ok/stores');",
            'void [inline, assigned, relDyn, aliasDyn, tplAliasDyn, tplRelDyn, okRuntime, okRuntimeNoIndex, okAliasDyn, okRelDyn];',
            'type Keep = Deep | Nested | Backtick | OkType | OkAliasType;',
            'export type { Keep };',
        ].join('\n');

        expect(scanSource('tests/e2e/sample.spec.ts', fixture)).toEqual({
            runtimeModuleLoads: [
                { file: 'tests/e2e/sample.spec.ts', specifier: '#/modules/Iota/useCases...' },
                { file: 'tests/e2e/sample.spec.ts', specifier: '#/modules/Zeta/useCases/run' },
                { file: 'tests/e2e/sample.spec.ts', specifier: '../../src/modules/Epsilon/useCases/run' },
                { file: 'tests/e2e/sample.spec.ts', specifier: '../../src/modules/Kappa/useCases...' },
                { file: 'tests/e2e/sample.spec.ts', specifier: '/src/modules/Alpha/models/Inline.ts' },
                { file: 'tests/e2e/sample.spec.ts', specifier: '/src/modules/Beta/useCases/helper.ts' },
                { file: 'tests/e2e/sample.spec.ts', specifier: '/src/modules/Gamma/presentations/probe.html' },
            ],
            typeImportExpressions: [
                { file: 'tests/e2e/sample.spec.ts', specifier: '#/modules/Eta/models/Secret' },
                { file: 'tests/e2e/sample.spec.ts', specifier: '../../src/modules/Delta/models/Deep' },
                { file: 'tests/e2e/sample.spec.ts', specifier: '../../src/modules/Theta/models/Secret' },
            ],
        });
    });

    it('matches the recorded runtimeModuleLoads census exactly', () => {
        const actual = getRepositoryScan().runtimeModuleLoads;
        const diff = diffEntries(actual, census.runtimeModuleLoads);

        expect(diff.added, 'new non-barrel runtime /src/modules/ loads in tests/').toEqual([]);
        expect(diff.removed, 'stale entries in tests/e2e/runtimeModuleImportCensus.json runtimeModuleLoads').toEqual(
            []
        );
    });

    it('matches the recorded typeImportExpressions census exactly', () => {
        const actual = getRepositoryScan().typeImportExpressions;
        const diff = diffEntries(actual, census.typeImportExpressions);

        expect(diff.added, 'new non-barrel import(...) type expressions in tests/').toEqual([]);
        expect(diff.removed, 'stale entries in tests/e2e/runtimeModuleImportCensus.json typeImportExpressions').toEqual(
            []
        );
    });
});
