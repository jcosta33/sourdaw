import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const modules = ['Arrangement', 'Metering', 'BrowserAi'];
const operations = new Set(['requestAdapter', 'getPreferredCanvasFormat']);

function memberName(node: ts.Node): string | undefined {
    if (ts.isPropertyAccessExpression(node)) {
        return node.name.text;
    }
    if (
        ts.isElementAccessExpression(node) &&
        (ts.isStringLiteral(node.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(node.argumentExpression))
    ) {
        return node.argumentExpression.text;
    }
    return undefined;
}

function isNavigator(node: ts.Node | undefined): boolean {
    if (node === undefined) {
        return false;
    }
    if (ts.isIdentifier(node)) {
        return node.text === 'navigator';
    }
    return (
        (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
        ts.isIdentifier(node.expression) &&
        ['window', 'self', 'globalThis'].includes(node.expression.text) &&
        memberName(node) === 'navigator'
    );
}

// This checks static access to navigator.gpu at its source. It does not resolve
// shadowed globals, computed keys, or aliases of navigator across statements.
function analyze(path: string, source: string): { accesses: string[]; operations: string[] } {
    if (!source.includes('navigator') && !source.includes('\\')) {
        return { accesses: [], operations: [] };
    }
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
    const accesses: string[] = [];
    const foundOperations: string[] = [];
    function visit(node: ts.Node): void {
        const name = memberName(node);
        if (name && operations.has(name)) {
            foundOperations.push(name);
        }
        if (
            (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
            isNavigator(node.expression) &&
            name === 'gpu'
        ) {
            accesses.push('navigator.gpu');
        }
        if (ts.isVariableDeclaration(node) && isNavigator(node.initializer) && ts.isObjectBindingPattern(node.name)) {
            for (const element of node.name.elements) {
                const bindingName = element.propertyName ?? element.name;
                if ((ts.isIdentifier(bindingName) || ts.isStringLiteral(bindingName)) && bindingName.text === 'gpu') {
                    accesses.push('navigator.gpu');
                }
            }
        }
        ts.forEachChild(node, visit);
    }
    visit(file);
    return { accesses, operations: foundOperations };
}

function accesses(path: string, source: string): string[] {
    return analyze(path, source).accesses;
}

function normalizePath(path: string, separator = sep): string {
    return path.split(separator).join('/');
}

function allowed(path: string): boolean {
    return (
        /^src\/modules\/(Arrangement|Metering)\/presentations\/renderers\//.test(path) ||
        path.startsWith('src/modules/BrowserAi/workers/')
    );
}

function productionFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
            return entry.name === '__tests__' ? [] : productionFiles(path);
        }
        return /\.tsx?$/.test(path) && !/\.(spec|test)\.tsx?$/.test(path) ? [path] : [];
    });
}

describe('realm-local GPU adapter access', () => {
    it.each(modules)('admits realm-local GPU access within %s', (module) => {
        const files = productionFiles(`src/modules/${module}`).map((path) => ({
            path: normalizePath(relative('.', path)),
            ...analyze(path, readFileSync(path, 'utf8')),
        }));
        const owners = [
            [
                'src/modules/Arrangement/presentations/renderers/createWebGpuRenderer.ts',
                ['requestAdapter', 'getPreferredCanvasFormat'],
            ],
            [
                'src/modules/Metering/presentations/renderers/createWebGpuSpectrumRenderer.ts',
                ['requestAdapter', 'getPreferredCanvasFormat'],
            ],
            ['src/modules/BrowserAi/workers/webGpuProbeWorker.ts', ['requestAdapter']],
        ] as const;
        for (const [path, expected] of owners.filter(([path]) => path.startsWith(`src/modules/${module}/`))) {
            const owner = files.find((file) => file.path === path);
            expect(owner?.accesses).toContain('navigator.gpu');
            expect(owner?.operations).toEqual(expect.arrayContaining([...expected]));
        }
        expect(
            files.filter((file) => file.accesses.length > 0 && !allowed(file.path)).map((file) => file.path)
        ).toEqual([]);
    });

    it.each([
        'navigator.gpu.requestAdapter()',
        'navigator?.gpu?.requestAdapter()',
        'navigator["gpu"]["requestAdapter"]()',
        'const gpu = navigator.gpu; gpu.requestAdapter()',
        'const { gpu: adapterApi } = navigator; adapterApi.requestAdapter()',
        'const { requestAdapter: acquire } = navigator.gpu',
        'navigator.gpu.getPreferredCanvasFormat()',
        'window.navigator.gpu.requestAdapter()',
        'globalThis["navigator"]["gpu"].requestAdapter()',
        'self.navigator.gpu.requestAdapter()',
        'navig\\u0061tor.gpu.requestAdapter()',
    ])('recognizes capability acquisition in %s', (source) => {
        expect(accesses('fixture.ts', source)).toContain('navigator.gpu');
    });

    it('normalizes platform path separators before classification', () => {
        expect(normalizePath('src\\modules\\Arrangement\\models\\example.ts', '\\')).toBe(
            'src/modules/Arrangement/models/example.ts'
        );
    });

    it('allows unrelated typed configuration with the same property names', () => {
        const source =
            'const settings = { requestAdapter: 42 }; const { requestAdapter: retrySetting } = settings; export const value: number = retrySetting;';
        expect(accesses('src/modules/Arrangement/models/settings.ts', source)).toEqual([]);
        expect(accesses('fixture.ts', 'settings.requestAdapter; settings["getPreferredCanvasFormat"]')).toEqual([]);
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
        const source = 'const gpu = globalThis.navigator.gpu; gpu.requestAdapter()';
        expect(accesses(path, source)).toEqual(['navigator.gpu']);
        expect(allowed(path)).toBe(expected);
    });
});
