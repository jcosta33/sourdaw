import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// A `default` key is drawn at rest, and only these announce it on or open and press it in.
const STATE_ATTRIBUTES = ['aria-pressed', 'aria-checked', 'aria-selected', 'aria-expanded'];

// Keys whose condition is not an on state, so there is nothing to announce.
const EXCUSED_KEYS = [
    // Whether the key can be used, which `disabled` announces.
    "modules/AiRuntime/presentations/components/AgentRunDecisionControls.tsx: isAvailable ? 'default' : 'ghost'",
    // Whether a recovery action takes the primary spot; Reload stays a one-shot action.
    "modules/WorkspaceShell/presentations/components/ProjectLoadFailureOverlay.tsx: actions.length > 0 ? 'default' : 'primary'",
    // Whether a plug-in-specific action takes the primary spot; this stays a one-shot action.
    "modules/WorkspaceShell/presentations/components/SafeStartDialog.tsx: hasLoadingPlugins ? 'default' : 'primary'",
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

function stringsIn(node: ts.Node): string[] {
    if (ts.isStringLiteralLike(node)) {
        return [node.text];
    }
    return node.getChildren().flatMap(stringsIn);
}

type Key = {
    readonly file: string;
    readonly line: number;
    readonly condition: string;
    /** The first of `STATE_ATTRIBUTES` the key carries. */
    readonly state: string | undefined;
};

/** Every `Button` in the file whose `variant` picks `default` by a condition. */
function conditionalDefaultKeys(path: string): Key[] {
    const source = readFileSync(path, 'utf8');
    // Parsing is the slow part, and a file without the word has no such key.
    if (!source.includes('default')) {
        return [];
    }
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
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
        if (ts.isStringLiteralLike(variant.expression) || !stringsIn(variant.expression).includes('default')) {
            return;
        }

        keys.push({
            file: relative(sourceRoot, path),
            line: file.getLineAndCharacterOfPosition(node.getStart()).line + 1,
            condition: variant.expression.getText(),
            state: attributes
                .map((attribute) => attribute.name.getText())
                .find((name) => STATE_ATTRIBUTES.includes(name)),
        });
    };
    visit(file);
    return keys;
}

describe('a key that turns default', () => {
    const keys = sourceFiles(sourceRoot).flatMap(conditionalDefaultKeys);

    it('says it is on or open, so that it is drawn pressed in', () => {
        const unannounced = keys
            .filter((key) => key.state === undefined && !EXCUSED_KEYS.includes(`${key.file}: ${key.condition}`))
            .map((key) => `${key.file}:${key.line}`);

        expect(unannounced).toEqual([]);
    });

    it('finds the keys it is there to read', () => {
        const announced = keys.map((key) => `${key.file}: ${key.state ?? 'unannounced'}`);

        expect(announced).toContain('modules/Arrangement/presentations/views/TimelineClipNavigator.tsx: aria-pressed');
        expect(announced).toContain(
            'modules/TimelineEditor/presentations/views/ClipView/waveform/WaveformEditorToolbar.tsx: aria-pressed'
        );
        expect(announced).toContain('modules/WorkspaceShell/presentations/views/ToolSelector.tsx: aria-checked');
    });

    it('excuses only keys that are still there', () => {
        const found = keys.filter((key) => key.state === undefined).map((key) => `${key.file}: ${key.condition}`);

        expect(EXCUSED_KEYS.filter((excused) => !found.includes(excused))).toEqual([]);
    });
});
