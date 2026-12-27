import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const writers = new Set(['addWarpMarker', 'setWarpState', 'removeWarpState', 'setAllWarpStates']);

function foreignWriters(text: string): string[] {
    const file = ts.createSourceFile('source.ts', text, ts.ScriptTarget.Latest, true);
    const namespaces = new Set<string>();
    const found: string[] = [];
    for (const statement of file.statements) {
        if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
            continue;
        }
        if (statement.importClause?.isTypeOnly) {
            continue;
        }
        if (!statement.moduleSpecifier.text.startsWith('#/modules/Arrangement/stores')) {
            continue;
        }
        const bindings = statement.importClause?.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) {
            namespaces.add(bindings.name.text);
        }
        if (bindings && ts.isNamedImports(bindings)) {
            for (const element of bindings.elements) {
                if (element.isTypeOnly) {
                    continue;
                }
                const original = element.propertyName?.text ?? element.name.text;
                if (writers.has(original)) {
                    found.push(original);
                }
            }
        }
    }
    function visit(node: ts.Node): void {
        if (
            ts.isVariableDeclaration(node) &&
            ts.isObjectBindingPattern(node.name) &&
            node.initializer &&
            ts.isIdentifier(node.initializer) &&
            namespaces.has(node.initializer.text)
        ) {
            for (const element of node.name.elements) {
                const name = element.propertyName ?? element.name;
                if (ts.isIdentifier(name) && writers.has(name.text)) {
                    found.push(name.text);
                }
            }
        }
        if (
            ts.isPropertyAccessExpression(node) &&
            ts.isIdentifier(node.expression) &&
            namespaces.has(node.expression.text) &&
            writers.has(node.name.text)
        ) {
            found.push(node.name.text);
        }
        if (
            ts.isElementAccessExpression(node) &&
            ts.isIdentifier(node.expression) &&
            namespaces.has(node.expression.text) &&
            ts.isStringLiteral(node.argumentExpression) &&
            writers.has(node.argumentExpression.text)
        ) {
            found.push(node.argumentExpression.text);
        }
        ts.forEachChild(node, visit);
    }
    visit(file);
    return found;
}

function productionFiles(directory: string): string[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) {
            return entry.name === '__tests__' ? [] : productionFiles(path);
        }
        return /\.tsx?$/.test(entry.name) && !/\.spec\.tsx?$/.test(entry.name) ? [path] : [];
    });
}

describe('ElasticAudio warp writer boundary', () => {
    it('detects named and namespace aliases while permitting reads', () => {
        expect(
            foreignWriters(
                "import { setWarpState as write, getWarpState as read } from '#/modules/Arrangement/stores'; read('c'); write('c', state);"
            )
        ).toEqual(['setWarpState']);
        expect(
            foreignWriters(
                "import * as arrangement from '#/modules/Arrangement/stores'; arrangement.getWarpState('c'); arrangement.addWarpMarker('c', 1, 1);"
            )
        ).toEqual(['addWarpMarker']);
        expect(
            foreignWriters(
                "import * as arrangement from '#/modules/Arrangement/stores'; arrangement['setWarpState']('c', state);"
            )
        ).toEqual(['setWarpState']);
        expect(
            foreignWriters(
                "import * as a from '#/modules/Arrangement/stores'; const { setWarpState: replace } = a; replace('c', state);"
            )
        ).toEqual(['setWarpState']);
        expect(foreignWriters("import type { setWarpState } from '#/modules/Arrangement/stores';")).toEqual([]);
        expect(foreignWriters("import { type setWarpState } from '#/modules/Arrangement/stores';")).toEqual([]);
        expect(
            foreignWriters("import { getWarpState } from '#/modules/Arrangement/stores'; getWarpState('c');")
        ).toEqual([]);
        expect(foreignWriters("import * as a from '#/modules/Arrangement/stores'; a.getWarpState('c');")).toEqual([]);
    });
    it('keeps foreign warp writer capability out of ElasticAudio production', () => {
        const root = resolve(process.cwd(), 'src/modules/ElasticAudio');
        const violations = productionFiles(root).flatMap((path) =>
            foreignWriters(readFileSync(path, 'utf8')).map((writer) => `${relative(root, path)}: ${writer}`)
        );
        expect(violations).toEqual([]);
    });
});
