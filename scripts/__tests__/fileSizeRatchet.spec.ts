import { describe, expect, it } from 'vitest';

import { countJavaScriptSourceLines, evaluateFileGrowth, productionFileLimits } from '../fileSizeRatchet';

describe('production line counting', () => {
    it('removes comment-only and blank lines while retaining code alongside comments', () => {
        const source = [
            '// only',
            'const first = 1; // inline',
            '/* opening',
            '   comment',
            '*/ const second = 2; /* another */',
            'const third = /* inline */ 3;',
            '   ',
        ].join('\n');
        expect(countJavaScriptSourceLines('example.ts', source)).toBe(3);
    });

    it('preserves strings, templates, regular expressions and JSX text containing comment markers', () => {
        const source = [
            'const url = "https://example.test";',
            'const pattern = /\\/\\//;',
            'const template = `/* text */`;',
            'const element = <div>/* visible */{/* hidden */}text</div>;',
        ].join('\n');
        expect(countJavaScriptSourceLines('example.tsx', source)).toBe(4);
    });

    it('handles empty sources, line endings and unterminated final lines', () => {
        expect(countJavaScriptSourceLines('example.ts', '')).toBe(0);
        expect(countJavaScriptSourceLines('example.ts', '// comment\r\nconst a = 1;\r\n\r\nconst b = 2;')).toBe(2);
        expect(countJavaScriptSourceLines('example.ts', 'const a = 1;\n')).toBe(1);
    });

    it('recognizes Unicode line separators even inside comments', () => {
        const source = 'const a = 1;\u2028/* comment\u2029still comment */\u2028const b = 2;';
        expect(countJavaScriptSourceLines('example.ts', source)).toBe(2);
    });

    it('retains JSX expression delimiters outside comment spans', () => {
        const source = ['const element = <div>', '  {/* hidden', '      text */}', '  visible', '</div>;'].join('\n');
        expect(countJavaScriptSourceLines('example.tsx', source)).toBe(5);
    });
});

describe('file growth evaluation', () => {
    it.each([
        [101, undefined, 'block'],
        [100, undefined, 'warn'],
        [80, undefined, 'pass'],
        [121, 120, 'block'],
        [120, 120, 'warn'],
        [110, 120, 'warn'],
        [100, 120, 'warn'],
        [80, 120, 'pass'],
    ] as const)('classifies %i lines with previous %s as %s', (after, previous, expected) => {
        expect(evaluateFileGrowth(after, previous, { warning: 80, hard: 100 })).toBe(expected);
    });
});

describe('production file limits', () => {
    it.each([
        ['src/View.tsx', { warning: 250, hard: 350 }],
        ['scripts/View.jsx', { warning: 250, hard: 350 }],
        ['scripts/task.mjs', { warning: 400, hard: 600 }],
        ['scripts/task.cts', { warning: 400, hard: 600 }],
        ['src/logic.mts', { warning: 300, hard: 400 }],
        ['src/logic.js', undefined],
        ['scripts/task.py', undefined],
        ['src/example.ts.md', undefined],
    ])('selects limits for %s', (path, expected) => {
        expect(productionFileLimits(path)).toEqual(expected);
    });
});
