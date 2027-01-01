import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { loadRepositorySnapshot } from '../checkReleaseInventory';
import { stringLiterals } from '../releaseInventoryStringLiterals';

const quotedPattern = 'const namePattern = /^name = "([^"\\r\\n]*)"$/mu;';

describe('release inventory string literals', () => {
    it('skips regex literals with odd quotes and retains a later URL literal', () => {
        const contents = [quotedPattern, 'const endpoint = "https://example.org/test";'].join('\n');

        expect(stringLiterals(contents)).toEqual(['https://example.org/test']);
    });

    it('reports a URL after a quoted regex literal in the repository snapshot', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-release-inventory-'));
        const path = 'src/peer.ts';
        mkdirSync(join(root, 'src'), { recursive: true });
        writeFileSync(
            join(root, path),
            [quotedPattern, 'export const endpoint = "https://example.org/test";'].join('\n')
        );

        try {
            expect(loadRepositorySnapshot(root, { snapshots: [], marks: [] }, [path]).externalReferences).toEqual([
                { file: path, value: 'https://example.org/test' },
            ]);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it.each(['src/peer.js', 'src/peer.mjs'])('recognizes regex literals in %s', (path) => {
        const contents = [quotedPattern, 'const endpoint = "https://example.org/javascript";'].join('\n');

        expect(stringLiterals(contents, path)).toEqual(['https://example.org/javascript']);
    });

    it('distinguishes regex literals in expression positions from division', () => {
        const contents = [
            'function describes(input: string): boolean {',
            '    if (input) return /["\']/u.test(input);',
            '    const match = input.match(/^name = "([^"\\r\\n]*)"$/mu);',
            '    const choice = match !== null ? /"/.test(input) : /\'/.test(input);',
            '    return choice;',
            '}',
            'const ratio = total / count;',
            'const scaled = ratio / 2;',
            'const endpoint = "https://example.org/division";',
            'const text = "/not-a-regex/";',
        ].join('\n');

        expect(stringLiterals(contents)).toEqual(['https://example.org/division', '/not-a-regex/']);
    });

    it('skips regex escapes and character classes without changing string extraction', () => {
        const contents = [
            String.raw`const escapedSlash = /\/["']/g;`,
            String.raw`const characterClass = /[/"']/u;`,
            'const endpoint = "https://example.org/regex-forms";',
        ].join('\n');

        expect(stringLiterals(contents)).toEqual(['https://example.org/regex-forms']);
    });

    it('preserves template literals, escapes, and comment handling after a regex literal', () => {
        const contents = [
            quotedPattern,
            String.raw`const escaped = "https:\/\/escaped.example.org/v1/\"quoted\"";`,
            "const template = `https://template.example.org/files/${name.split('/')}`;",
            'const pattern = /["\']/u;',
            '// "https://line-comment.example.org/"',
            '/* "https://block-comment.example.org/" */',
            '# "https://hash-comment.example.org/"',
            'const endpoint = "https://example.org/after-comments";',
        ].join('\n');

        expect(stringLiterals(contents)).toEqual([
            String.raw`https:\/\/escaped.example.org/v1/\"quoted\"`,
            "https://template.example.org/files/${name.split('/')}",
            'https://example.org/after-comments',
        ]);
    });

    it('parses TSX regex literals without treating JSX text as a string continuation', () => {
        const contents = [
            'export const View = () => <div title="ok">https://not-a-literal.example.org</div>;',
            'const pattern = /["]/u;',
            'const endpoint = "https://example.org/tsx";',
        ].join('\n');

        expect(stringLiterals(contents, 'src/View.tsx')).toEqual(['ok', 'https://example.org/tsx']);
    });

    it('leaves non-JS slashes and hash comments on the legacy scanner', () => {
        const contents = [
            'ENDPOINT=/tmp/path/"https://shell.example.org/test";',
            '# "https://shell-comment.example.org/"',
            'HASH_URL="https://after-shell-comment.example.org/";',
        ].join('\n');

        expect(stringLiterals(contents, 'scripts/deploy.sh')).toEqual([
            'https://shell.example.org/test',
            'https://after-shell-comment.example.org/',
        ]);
    });
});
