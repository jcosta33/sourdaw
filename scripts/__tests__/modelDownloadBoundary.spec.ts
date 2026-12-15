import { readFileSync } from 'node:fs';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

function propertyPath(node: ts.Expression): string[] {
    if (ts.isIdentifier(node)) {
        return [node.text];
    }
    if (ts.isPropertyAccessExpression(node)) {
        return [...propertyPath(node.expression), node.name.text];
    }
    return [];
}

function hasDirectDownloadIo(source: string): boolean {
    const tree = ts.createSourceFile('operation.ts', source, ts.ScriptTarget.Latest, true);
    function visits(node: ts.Node): boolean {
        if (ts.isCallExpression(node)) {
            const path = propertyPath(node.expression);
            if (
                path.join('.') === 'fetch' ||
                path.join('.') === 'globalThis.fetch' ||
                path.slice(0, -1).join('.') === 'crypto.subtle' ||
                path.slice(0, -1).join('.') === 'globalThis.crypto.subtle'
            ) {
                return true;
            }
        }
        return ts.forEachChild(node, visits) ?? false;
    }
    return visits(tree);
}

describe('model download operation boundaries', () => {
    it('distinguishes repository calls from direct platform access', () => {
        expect(hasDirectDownloadIo('await readVoiceArtifact(voice);')).toBe(false);
        expect(
            hasDirectDownloadIo(readFileSync('src/modules/BrowserAi/repositories/fetchKokoroVoiceStyle.ts', 'utf8'))
        ).toBe(true);
        expect(hasDirectDownloadIo('await fetch(url);')).toBe(true);
        expect(hasDirectDownloadIo('await globalThis.crypto.subtle.digest("SHA-256", bytes);')).toBe(true);
    });

    it.each([
        'src/modules/AiRuntime/useCases/voiceInput/downloadWhisperModel.ts',
        'src/modules/BrowserAi/useCases/renderKokoroTts.ts',
    ])('%s delegates download I/O to repositories', (path) => {
        expect(hasDirectDownloadIo(readFileSync(path, 'utf8'))).toBe(false);
    });
});
