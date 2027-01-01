import { readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { colourUtilities } from '../testing/primaryUse';
import { readStylesheet } from '../testing/readStylesheet';

type UndeclaredColourReference = {
    line: number;
    token: string;
    reference: string;
};

type TextFragment = {
    baseLine: number;
    text: string;
};

type CssScanState = 'code' | 'single' | 'double' | 'blockComment';

const CSS_QUOTE_BY_STATE = {
    single: "'",
    double: '"',
} as const;

const scriptKindByExtension = new Map<string, ts.ScriptKind>([
    ['.ts', ts.ScriptKind.TS],
    ['.tsx', ts.ScriptKind.TSX],
    ['.mts', ts.ScriptKind.TS],
    ['.cts', ts.ScriptKind.TS],
    ['.js', ts.ScriptKind.JS],
    ['.jsx', ts.ScriptKind.JSX],
    ['.mjs', ts.ScriptKind.JS],
    ['.cjs', ts.ScriptKind.JS],
]);

const sourceRoot = resolve(process.cwd(), 'src');
const checkedExtensions = new Set([...scriptKindByExtension.keys(), '.css']);

function stripCssCommentsPreservingStrings(source: string): string {
    const out: string[] = [];
    let state: CssScanState = 'code';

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
            } else if (ch === '/' && next === '*') {
                state = 'blockComment';
                out.push('  ');
                i += 1;
            } else {
                out.push(ch);
            }
            continue;
        }

        if (state === 'single' || state === 'double') {
            const quote = CSS_QUOTE_BY_STATE[state];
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

function collectDeclaredColourTokens(): ReadonlySet<string> {
    // readStylesheet expands only the entry's sibling partial directory (tokens/ or main/),
    // so read both entries to cover tokens/*.css and @theme inline blocks in main/*.css.
    const combinedStyles = [
        stripCssCommentsPreservingStrings(readStylesheet('src/styles/tokens.css')),
        stripCssCommentsPreservingStrings(readStylesheet('src/styles/main.css')),
    ].join('\n');

    const tokens = new Set<string>();
    for (const blockMatch of combinedStyles.matchAll(/^@theme(?:\s+inline)?\s*\{([^}]*)\}/gmu)) {
        const block = blockMatch[1] ?? '';
        for (const declMatch of block.matchAll(/(--[\w-]+)\s*:/gu)) {
            const name = declMatch[1];
            if (name) {
                tokens.add(name);
            }
        }
    }
    return tokens;
}

const declaredColourTokens = collectDeclaredColourTokens();

function lineOffsetIn(text: string, index: number): number {
    let offset = 0;
    for (let i = 0; i < index; i += 1) {
        if (text[i] === '\n') {
            offset += 1;
        }
    }
    return offset;
}

function isScannableStringNode(node: ts.Node): boolean {
    return (
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)
    );
}

function collectScriptStringFragments(filePath: string, source: string): TextFragment[] {
    const scriptKind = scriptKindByExtension.get(extname(filePath)) ?? ts.ScriptKind.TS;
    const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, scriptKind);
    const fragments: TextFragment[] = [];

    const visit = (node: ts.Node): void => {
        if (isScannableStringNode(node)) {
            const start = node.getStart(sourceFile);
            fragments.push({
                baseLine: sourceFile.getLineAndCharacterOfPosition(start).line + 1,
                text: node.getText(sourceFile),
            });
        }
        ts.forEachChild(node, visit);
    };

    visit(sourceFile);
    return fragments;
}

function findUndeclaredColourTokens(
    source: string,
    filePath: string,
    declared: ReadonlySet<string>
): UndeclaredColourReference[] {
    const isCss = extname(filePath) === '.css';
    let fragments: TextFragment[];
    if (isCss) {
        fragments = [{ baseLine: 1, text: stripCssCommentsPreservingStrings(source) }];
    } else {
        fragments = collectScriptStringFragments(filePath, source);
    }

    const specificMatchers: ReadonlyArray<{ pattern: RegExp; toToken: (capture: string) => string }> = [
        {
            pattern: new RegExp(`(?<![\\w-])(?:${colourUtilities})-state-([\\w-]+)(?![\\w-])`, 'gu'),
            toToken: (capture) => `--color-state-${capture}`,
        },
        {
            pattern: /var\(\s*(--color-[\w-]+)(?![\w-])/gu,
            toToken: (capture) => capture,
        },
        {
            pattern: new RegExp(
                `(?<![\\w-])(?:${colourUtilities})-\\(\\s*(?:color:\\s*)?(--color-[\\w-]+)\\s*\\)`,
                'gu'
            ),
            toToken: (capture) => capture,
        },
    ];
    const bareTokenPattern = /(?<![\w-])(--color-[\w-]+)(?![\w-])/gu;

    const findings: UndeclaredColourReference[] = [];
    const seen = new Set<string>();

    for (const fragment of fragments) {
        const coveredSpans: Array<readonly [number, number]> = [];

        for (const { pattern, toToken } of specificMatchers) {
            for (const match of fragment.text.matchAll(pattern)) {
                const capture = match[1];
                if (!capture) {
                    continue;
                }
                const start = match.index;
                const end = start + match[0].length;
                coveredSpans.push([start, end]);

                const token = toToken(capture);
                if (declared.has(token)) {
                    continue;
                }
                const line = fragment.baseLine + lineOffsetIn(fragment.text, start);
                const reference = match[0];
                const key = `${line}:${token}:${reference}`;
                if (seen.has(key)) {
                    continue;
                }
                seen.add(key);
                findings.push({ line, token, reference });
            }
        }

        if (isCss) {
            continue;
        }

        for (const match of fragment.text.matchAll(bareTokenPattern)) {
            const token = match[1];
            if (!token || declared.has(token)) {
                continue;
            }
            const start = match.index;
            const end = start + match[0].length;
            if (coveredSpans.some(([spanStart, spanEnd]) => start >= spanStart && end <= spanEnd)) {
                continue;
            }
            const line = fragment.baseLine + lineOffsetIn(fragment.text, start);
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
    return (
        relativePath.startsWith('styles/testing/') ||
        relativePath.startsWith('modules/AudioRendering/workers/vendor/') ||
        relativePath.startsWith('modules/AudioEngine/wasm/')
    );
}

function listCheckedSources(): string[] {
    const paths: string[] = [];
    for (const entry of readdirSync(sourceRoot, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) {
            continue;
        }
        const relativePath = relative(sourceRoot, join(entry.parentPath, entry.name)).split(sep).join('/');
        if (!checkedExtensions.has(extname(relativePath)) || isExcludedSource(relativePath)) {
            continue;
        }
        paths.push(relativePath);
    }
    return paths.sort();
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
        '--color-key-label',
    ])('includes %s in declared theme tokens', (token) => {
        expect(declaredColourTokens.has(token)).toBe(true);
    });

    it.each([
        { source: 'className="text-state-active"', filePath: 'fixture.tsx', token: '--color-state-active' },
        { source: 'className="hover:bg-state-missing/50"', filePath: 'fixture.tsx', token: '--color-state-missing' },
        { source: 'className="border-t-state-ghost"', filePath: 'fixture.tsx', token: '--color-state-ghost' },
        { source: 'className="bg-state-missing_2"', filePath: 'fixture.tsx', token: '--color-state-missing_2' },
        { source: 'color: var(--color-accent-blue);', filePath: 'fixture.css', token: '--color-accent-blue' },
        { source: 'color: var(--color-accent_blue);', filePath: 'fixture.css', token: '--color-accent_blue' },
        { source: 'className="bg-[var(--color-missing)]"', filePath: 'fixture.tsx', token: '--color-missing' },
        { source: 'className="bg-(--color-lamp-line-play)"', filePath: 'fixture.tsx', token: '--color-lamp-line-play' },
        { source: 'className="text-(color:--color-missing)"', filePath: 'fixture.tsx', token: '--color-missing' },
        { source: 'className="bg-(--color-missing_2)"', filePath: 'fixture.tsx', token: '--color-missing_2' },
        {
            source: "const accent = resolveToken('--color-accent-blue', '#58b8e8');",
            filePath: 'fixture.ts',
            token: '--color-accent-blue',
        },
        {
            source: "const gold = getComputedStyle(canvas).getPropertyValue('--color-accent-gold');",
            filePath: 'fixture.ts',
            token: '--color-accent-gold',
        },
        {
            source: "const map = { sel: '--color-map-missing' };",
            filePath: 'fixture.ts',
            token: '--color-map-missing',
        },
        {
            source: 'const view = <Swatch colorVar="--color-prop-missing" />;',
            filePath: 'fixture.tsx',
            token: '--color-prop-missing',
        },
    ])('flags undeclared $token in $source', ({ source, filePath, token }) => {
        expect(findUndeclaredColourTokens(source, filePath, declaredColourTokens)).toEqual([
            expect.objectContaining({ line: 1, token }),
        ]);
    });

    it('ignores declared tokens, JSX text, regexes, and comments while keeping tokens after URLs', () => {
        const cleanSource = [
            "const a = 'text-state-danger bg-(--color-state-success)';",
            "const b = resolveToken('--color-accent-cyan', '#7fb8c4');",
            "const c = '--color-key-label';",
            "const jsx = <p>Doesn't change yet.{/* text-state-example */}</p>;",
            'const re = /\\/\\*`/;',
            'const nested = `${flag ? `b` : `c`}`;',
            '// var(--color-example)',
            '/* text-state-example',
            '   bg-(--color-example) */',
        ].join('\n');
        expect(findUndeclaredColourTokens(cleanSource, 'fixture.tsx', declaredColourTokens)).toEqual([]);

        const afterUrlInTs = [
            '/* line 1',
            '   line 2 */',
            "const u = 'https://example.com'; const c = 'text-state-missing';",
        ].join('\n');
        expect(findUndeclaredColourTokens(afterUrlInTs, 'fixture.ts', declaredColourTokens)).toEqual([
            { line: 3, token: '--color-state-missing', reference: 'text-state-missing' },
        ]);

        const afterUrlInCss = ".x { background: url('https://example.com'); color: var(--color-missing-css); }";
        expect(findUndeclaredColourTokens(afterUrlInCss, 'fixture.css', declaredColourTokens)).toEqual([
            { line: 1, token: '--color-missing-css', reference: 'var(--color-missing-css' },
        ]);
    });

    it('finds no undeclared colour tokens in src/', () => {
        const violations: string[] = [];

        for (const relativePath of listCheckedSources()) {
            const source = readFileSync(join(sourceRoot, relativePath), 'utf8');
            for (const hit of findUndeclaredColourTokens(source, relativePath, declaredColourTokens)) {
                violations.push(`${relativePath}:${hit.line} ${hit.reference} (${hit.token})`);
            }
        }

        expect(violations).toEqual([]);
    }, 60_000);
});
