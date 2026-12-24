import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// A `secondary` key is drawn at rest, and only these announce it on or open and press it in.
const STATE_ATTRIBUTES = ['aria-pressed', 'aria-checked', 'aria-selected', 'aria-expanded'];

// Here the condition says whether the key can be used, which `disabled` announces. It is not an on state.
const AVAILABILITY_KEYS = [
    "modules/AiRuntime/presentations/components/AgentRunDecisionControls.tsx: isAvailable ? 'secondary' : 'ghost'",
];

const sourceRoot = resolve(process.cwd(), 'src');

function sourceFiles(directory: string): string[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) {
            return entry.name === '__tests__' ? [] : sourceFiles(path);
        }
        return entry.name.endsWith('.tsx') ? [path] : [];
    });
}

function namesSecondary(node: ts.Node): boolean {
    if (ts.isStringLiteralLike(node)) {
        return node.text === 'secondary';
    }
    return node.getChildren().some(namesSecondary);
}

type Key = {
    readonly file: string;
    readonly line: number;
    readonly condition: string;
    readonly announced: boolean;
};

/** Every `Button` in the file whose `variant` picks `secondary` by a condition. */
function conditionalSecondaryKeys(path: string): Key[] {
    const file = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const keys: Key[] = [];
    const visit = (node: ts.Node): void => {
        ts.forEachChild(node, visit);
        if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) {
            return;
        }
        if (node.tagName.getText() !== 'Button') {
            return;
        }

        const attributes = node.attributes.properties.filter(ts.isJsxAttribute);
        const variant = attributes.find((attribute) => attribute.name.getText() === 'variant')?.initializer;
        if (variant === undefined || !ts.isJsxExpression(variant) || variant.expression === undefined) {
            return;
        }
        if (ts.isStringLiteralLike(variant.expression) || !namesSecondary(variant.expression)) {
            return;
        }

        keys.push({
            file: relative(sourceRoot, path),
            line: file.getLineAndCharacterOfPosition(node.getStart()).line + 1,
            condition: variant.expression.getText(),
            announced: attributes.some((attribute) => STATE_ATTRIBUTES.includes(attribute.name.getText())),
        });
    };
    visit(file);
    return keys;
}

describe('a key that turns secondary', () => {
    const keys = sourceFiles(sourceRoot).flatMap(conditionalSecondaryKeys);

    it('says it is on or open, so that it is drawn pressed in', () => {
        const unannounced = keys
            .filter((key) => !key.announced && !AVAILABILITY_KEYS.includes(`${key.file}: ${key.condition}`))
            .map((key) => `${key.file}:${key.line}`);

        expect(keys.length).toBeGreaterThan(AVAILABILITY_KEYS.length);
        expect(unannounced).toEqual([]);
    });

    it('excuses only keys that are still there', () => {
        const found = keys.filter((key) => !key.announced).map((key) => `${key.file}: ${key.condition}`);

        expect(AVAILABILITY_KEYS.filter((excused) => !found.includes(excused))).toEqual([]);
    });
});
