import { readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';

import { describe, expect, it } from 'vitest';

import { colourUtilities } from '../testing/primaryUse';
import { darkDeclarations } from '../testing/themeTokens';

type UndeclaredColourReference = {
    line: number;
    token: string;
    reference: string;
};

type ScanState = 'code' | 'single' | 'double' | 'template' | 'lineComment' | 'blockComment';

const sourceRoot = resolve(process.cwd(), 'src');
const checkedExtensions = new Set(['.ts', '.tsx', '.css', '.js', '.jsx', '.mjs', '.cjs']);
const declaredColourTokens: ReadonlySet<string> = new Set(darkDeclarations.keys());

function stripCommentsPreservingStrings(source: string, isCss = false): string {
    const out: string[] = [];
    let state: ScanState = 'code';

    for (let i = 0; i < source.length; i += 1) {
        const ch = source[i] ?? '';
        const next = source[i + 1] ?? '';

        if (state === 'code') {
            if (ch === "'") {
                state = 'single';
                out.push(ch);
            } else if (ch === '"') {
                state = 'double';
                out.push(ch);
            } else if (!isCss && ch === '`') {
                state = 'template';
                out.push(ch);
            } else if (ch === '/' && next === '*') {
                state = 'blockComment';
                out.push('  ');
                i += 1;
            } else if (!isCss && ch === '/' && next === '/') {
                state = 'lineComment';
                out.push('  ');
                i += 1;
            } else {
                out.push(ch);
            }
            continue;
        }

        if (state === 'single' || state === 'double' || state === 'template') {
            const quote = state === 'single' ? "'" : state === 'double' ? '"' : '`';
            if (ch === '\\' && i + 1 < source.length) {
                out.push(ch, next);
                i += 1;
            } else if (ch === quote) {
                state = 'code';
                out.push(ch);
            } else {
                out.push(ch);
            }
            continue;
        }

        if (state === 'lineComment') {
            if (ch === '\n') {
                state = 'code';
                out.push('\n');
            } else if (ch === '\r') {
                out.push('\r');
            } else {
                out.push(' ');
            }
            continue;
        }

        if (ch === '*' && next === '/') {
            state = 'code';
            out.push('  ');
            i += 1;
        } else if (ch === '\n' || ch === '\r') {
            out.push(ch);
        } else {
            out.push(' ');
        }
    }

    return out.join('');
}

function lineNumberAt(source: string, index: number): number {
    let line = 1;
    for (let i = 0; i < index; i += 1) {
        if (source[i] === '\n') {
            line += 1;
        }
    }
    return line;
}

function findUndeclaredColourTokens(
    source: string,
    isCss: boolean,
    declared: ReadonlySet<string>
): UndeclaredColourReference[] {
    const stripped = stripCommentsPreservingStrings(source, isCss);
    const matchers: ReadonlyArray<{ pattern: RegExp; toToken: (capture: string) => string }> = [
        {
            pattern: new RegExp(`(?<![\\w-])(?:${colourUtilities})-state-([a-zA-Z0-9-]+)(?![\\w-])`, 'gu'),
            toToken: (capture) => `--color-state-${capture}`,
        },
        {
            pattern: /var\(\s*(--color-[a-zA-Z0-9-]+)/gu,
            toToken: (capture) => capture,
        },
        {
            pattern: new RegExp(`(?<![\\w-])(?:${colourUtilities})-\\(\\s*(--color-[a-zA-Z0-9-]+)\\s*\\)`, 'gu'),
            toToken: (capture) => capture,
        },
        {
            pattern: /(?:resolveToken|getPropertyValue)\(\s*['"`](--color-[a-zA-Z0-9-]+)['"`]/gu,
            toToken: (capture) => capture,
        },
    ];

    const findings: UndeclaredColourReference[] = [];
    const seen = new Set<string>();

    for (const { pattern, toToken } of matchers) {
        for (const match of stripped.matchAll(pattern)) {
            const capture = match[1];
            if (!capture) {
                continue;
            }
            const token = toToken(capture);
            if (declared.has(token)) {
                continue;
            }
            const line = lineNumberAt(stripped, match.index ?? 0);
            const reference = match[0];
            const key = `${line}:${token}:${reference}`;
            if (seen.has(key)) {
                continue;
            }
            seen.add(key);
            findings.push({ line, token, reference });
        }
    }

    return findings.sort((a, b) => a.line - b.line || a.token.localeCompare(b.token));
}

function isExcludedSource(relativePath: string): boolean {
    if (relativePath.split('/').includes('__tests__')) {
        return true;
    }
    if (/\.(?:spec|test)\.[^.]+$/u.test(relativePath)) {
        return true;
    }
    return relativePath.startsWith('styles/testing/');
}

function listCheckedSources(): string[] {
    return readdirSync(sourceRoot, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((file) => relative(sourceRoot, join(file.parentPath, file.name)).split(sep).join('/'))
        .filter((path) => checkedExtensions.has(extname(path)) && !isExcludedSource(path))
        .sort();
}

describe('declared colour tokens', () => {
    it.each([
        '--color-state-danger',
        '--color-state-success',
        '--color-control-fill-patina',
        '--color-accent-orange',
        '--color-accent-cyan',
        '--color-accent-lavender',
        '--color-accent-amber',
        '--color-text-secondary',
    ])('includes %s in declared theme tokens', (token) => {
        expect(declaredColourTokens.has(token)).toBe(true);
    });

    it.each([
        { source: 'className="text-state-active"', isCss: false, token: '--color-state-active' },
        { source: 'className="hover:bg-state-missing/50"', isCss: false, token: '--color-state-missing' },
        { source: 'className="border-t-state-ghost"', isCss: false, token: '--color-state-ghost' },
        { source: 'color: var(--color-accent-blue);', isCss: true, token: '--color-accent-blue' },
        { source: 'className="bg-[var(--color-missing)]"', isCss: false, token: '--color-missing' },
        { source: 'className="bg-(--color-lamp-line-play)"', isCss: false, token: '--color-lamp-line-play' },
        {
            source: "const accent = resolveToken('--color-accent-blue', '#58b8e8');",
            isCss: false,
            token: '--color-accent-blue',
        },
        {
            source: "const gold = getComputedStyle(canvas).getPropertyValue('--color-accent-gold');",
            isCss: false,
            token: '--color-accent-gold',
        },
    ])('flags undeclared $token in $source', ({ source, isCss, token }) => {
        expect(findUndeclaredColourTokens(source, isCss, declaredColourTokens)).toEqual([
            expect.objectContaining({ line: 1, token }),
        ]);
    });

    it('ignores declared tokens and comments while keeping tokens after URLs in strings', () => {
        const cleanSource = [
            "const a = 'text-state-danger bg-(--color-state-success)';",
            "const b = resolveToken('--color-accent-cyan', '#7fb8c4');",
            '// var(--color-example)',
            '/* text-state-example',
            '   bg-(--color-example) */',
        ].join('\n');
        expect(findUndeclaredColourTokens(cleanSource, false, declaredColourTokens)).toEqual([]);

        const afterUrlInTs = "/* line 1\n   line 2 */\nconst u = 'https://example.com'; const c = 'text-state-missing';";
        expect(findUndeclaredColourTokens(afterUrlInTs, false, declaredColourTokens)).toEqual([
            { line: 3, token: '--color-state-missing', reference: 'text-state-missing' },
        ]);

        const afterUrlInCss = ".x { background: url('https://example.com'); color: var(--color-missing-css); }";
        expect(findUndeclaredColourTokens(afterUrlInCss, true, declaredColourTokens)).toEqual([
            { line: 1, token: '--color-missing-css', reference: 'var(--color-missing-css' },
        ]);
    });

    it('finds no undeclared colour tokens in src/', () => {
        const violations: string[] = [];

        for (const relativePath of listCheckedSources()) {
            const source = readFileSync(join(sourceRoot, relativePath), 'utf8');
            const isCss = extname(relativePath) === '.css';
            for (const hit of findUndeclaredColourTokens(source, isCss, declaredColourTokens)) {
                violations.push(`${relativePath}:${hit.line} ${hit.reference} (${hit.token})`);
            }
        }

        expect(violations).toEqual([]);
    }, 60_000);
});
