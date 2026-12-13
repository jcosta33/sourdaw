import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const modules = ['Arrangement', 'Metering', 'BrowserAi'];
const operations = new Set(['requestAdapter', 'getPreferredCanvasFormat']);

function propertyName(node: ts.Node): string | undefined {
    if (ts.isPropertyAccessExpression(node)) return node.name.text;
    if (
        ts.isElementAccessExpression(node) &&
        (ts.isStringLiteral(node.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(node.argumentExpression))
    ) {
        return node.argumentExpression.text;
    }
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
        const name = node.propertyName ?? node.name;
        if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
    }
    return undefined;
}

// Recognizes named access and destructuring, not computed keys or interprocedural dataflow.
function accesses(path: string, source: string): string[] {
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
    const found: string[] = [];
    function visit(node: ts.Node): void {
        const name = propertyName(node);
        if (name && operations.has(name)) found.push(name);
        ts.forEachChild(node, visit);
    }
    visit(file);
    return found;
}

function normalizePath(path: string, separator = sep): string {
    return path.split(separator).join('/');
}

function allowed(path: string): boolean {
    return (
        /^src\/modules\/(Arrangement|Metering)\/presentations\/renderers\//.test(path) ||
        /^src\/modules\/BrowserAi\/workers\//.test(path)
    );
}

function productionFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) return entry.name === '__tests__' ? [] : productionFiles(path);
        return /\.tsx?$/.test(path) && !/\.(spec|test)\.tsx?$/.test(path) ? [path] : [];
    });
}

describe('realm-local GPU adapter access', () => {
    it('admits the three owning layers and rejects access in other layers', () => {
        const found = modules
            .flatMap((module) => productionFiles(`src/modules/${module}`))
            .flatMap((path) =>
                accesses(path, readFileSync(path, 'utf8')).map((operation) => ({
                    path: normalizePath(relative('.', path)),
                    operation,
                }))
            );
        expect(found).toEqual(
            expect.arrayContaining([
                {
                    path: 'src/modules/Arrangement/presentations/renderers/createWebGpuRenderer.ts',
                    operation: 'requestAdapter',
                },
                {
                    path: 'src/modules/Arrangement/presentations/renderers/createWebGpuRenderer.ts',
                    operation: 'getPreferredCanvasFormat',
                },
                {
                    path: 'src/modules/Metering/presentations/renderers/createWebGpuSpectrumRenderer.ts',
                    operation: 'requestAdapter',
                },
                {
                    path: 'src/modules/Metering/presentations/renderers/createWebGpuSpectrumRenderer.ts',
                    operation: 'getPreferredCanvasFormat',
                },
                { path: 'src/modules/BrowserAi/workers/webGpuProbeWorker.ts', operation: 'requestAdapter' },
            ])
        );
        expect(found.filter(({ path }) => !allowed(path))).toEqual([]);
    });

    it.each([
        ['navigator.gpu.requestAdapter()', 'requestAdapter'],
        ['const gpu = navigator.gpu; gpu.requestAdapter()', 'requestAdapter'],
        ['navigator.gpu?.["requestAdapter"]()', 'requestAdapter'],
        ['const { requestAdapter: acquire } = navigator.gpu', 'requestAdapter'],
        ['navigator.gpu["getPreferredCanvasFormat"]()', 'getPreferredCanvasFormat'],
    ])('recognizes %s', (source, operation) => {
        expect(accesses('fixture.ts', source)).toContain(operation);
    });

    it('normalizes platform path separators before classification', () => {
        expect(normalizePath('src\\modules\\Arrangement\\models\\example.ts', '\\')).toBe(
            'src/modules/Arrangement/models/example.ts'
        );
    });

    it('does not treat an array binding name as a property', () => {
        expect(accesses('fixture.ts', 'const [requestAdapter] = unrelatedTuple')).toEqual([]);
    });

    it('allows a surface availability check without adapter acquisition', () => {
        expect(accesses('fixture.ts', "'gpu' in navigator")).toEqual([]);
    });

    it.each([
        ['src/modules/Arrangement/presentations/renderers/example.ts', true],
        ['src/modules/Metering/presentations/renderers/example.ts', true],
        ['src/modules/BrowserAi/workers/tfjsInferenceWorkerRuntime.ts', true],
        ['src/modules/Arrangement/presentations/views/example.ts', false],
        ['src/modules/Metering/useCases/example.ts', false],
        ['src/modules/Arrangement/models/example.ts', false],
        ['src/modules/BrowserAi/repositories/probeBroker.ts', false],
    ])('classifies %s', (path, expected) => {
        const source = 'const gpu = navigator.gpu; gpu.requestAdapter()';
        expect(accesses(path, source)).toEqual(['requestAdapter']);
        expect(allowed(path)).toBe(expected);
    });
});
