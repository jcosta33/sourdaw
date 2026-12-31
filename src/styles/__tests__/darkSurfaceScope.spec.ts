import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { readStylesheet } from '../testing/readStylesheet';
import { contrastRatio, readThemeToken } from '../testing/themeTokens';

const tokensStylesheet = readStylesheet('src/styles/tokens.css').replaceAll(/\/\*[\s\S]*?\*\//gu, '');

const darkDisplaySources = ['CompressorCurve', 'DistortionCurve', 'OscillatorWaveform'].map((name) =>
    readFileSync(resolve(process.cwd(), `src/components/daw/visualizers/${name}.tsx`), 'utf8')
);

const parseDarkSurfaceScope = (): ReadonlyMap<string, string> => {
    const block = /^\[data-surface-theme='dark'\]\s*\{([^}]*)\}/mu.exec(tokensStylesheet)?.[1];
    if (block === undefined) {
        throw new Error("tokens.css has no [data-surface-theme='dark'] block");
    }
    return new Map(
        Array.from(block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/gu), (match): [string, string] => [
            match[1] ?? '',
            (match[2] ?? '').trim(),
        ])
    );
};

const darkSurfaceDeclarations = parseDarkSurfaceScope();

const resolveScopedToken = (name: string): string => {
    const value = darkSurfaceDeclarations.get(name);
    if (value === undefined) {
        throw new Error(`[data-surface-theme='dark'] does not declare ${name}`);
    }
    const reference = /^var\((--[\w-]+)\)$/u.exec(value)?.[1];
    return reference === undefined ? value : resolveScopedToken(reference);
};

/** Every sheet the scope paints, from the deepest ground to a raised one. */
const SCOPE_GROUNDS = ['--surface-deep', '--surface-base', '--surface-default', '--surface-raised'] as const;

const REQUIRED_TOKENS = [
    '--color-background',
    '--color-foreground',
    '--color-muted-foreground',
    '--color-name-idle',
    '--color-text-primary',
    '--color-text-secondary',
    '--color-text-name',
    '--color-choice',
    '--color-choice-idle',
    '--color-choice-fill',
    '--color-choice-fill-hover',
    '--color-accent-cyan',
    '--color-accent-mint',
    '--color-accent-lavender',
    '--color-accent-peach',
    '--color-accent-orange',
    '--color-lit',
    '--color-border-focus',
    '--color-ring',
    '--color-border',
    '--color-recess-floor',
    '--shadow-recess',
    '--color-picture-ground',
    '--color-picture-mix',
    '--color-picture-beat',
    '--picture-tint',
    '--shadow-picture',
] as const;

const TEXT_CONTRAST_TOKENS = [
    '--color-foreground',
    '--color-muted-foreground',
    '--color-name-idle',
    '--color-choice',
    '--color-choice-idle',
    '--color-accent-cyan',
    '--color-accent-mint',
    '--color-accent-lavender',
    '--color-accent-peach',
    '--color-accent-orange',
] as const;

const FOCUS_CONTRAST_TOKENS = ['--color-border-focus', '--color-ring'] as const;

describe('dark surface scope', () => {
    it('matches @theme dark values for every declared token', () => {
        for (const token of darkSurfaceDeclarations.keys()) {
            expect(resolveScopedToken(token), token).toBe(readThemeToken('dark', token));
        }
    });

    it('declares all required core tokens and semantic aliases', () => {
        for (const token of REQUIRED_TOKENS) {
            expect(darkSurfaceDeclarations.has(token), token).toBe(true);
        }
    });

    it('draws names in the secondary tone in Dark and in a dark scope, and in the primary tone in Light', () => {
        const darkSecondary = readThemeToken('dark', '--color-text-secondary');

        expect(readThemeToken('dark', '--color-text-name')).toBe(darkSecondary);
        expect(resolveScopedToken('--color-text-name')).toBe(darkSecondary);
        expect(darkSecondary).not.toBe(readThemeToken('dark', '--color-text-primary'));
        expect(readThemeToken('light', '--color-text-name')).toBe(readThemeToken('light', '--color-text-primary'));
    });

    it('keeps text, choice, and accent tokens at 4.5:1 or higher on the scoped sheets', () => {
        for (const token of TEXT_CONTRAST_TOKENS) {
            const color = resolveScopedToken(token);
            for (const ground of SCOPE_GROUNDS) {
                const ratio = contrastRatio(color, resolveScopedToken(ground));
                expect(ratio, `${token} on ${ground}`).toBeGreaterThanOrEqual(4.5);
            }
        }
    });

    it('keeps focus ring tokens at 3:1 or higher on the scoped sheets', () => {
        for (const token of FOCUS_CONTRAST_TOKENS) {
            const color = resolveScopedToken(token);
            for (const ground of SCOPE_GROUNDS) {
                const ratio = contrastRatio(color, resolveScopedToken(ground));
                expect(ratio, `${token} on ${ground}`).toBeGreaterThanOrEqual(3);
            }
        }
    });

    it('is applied to the curve displays, which stay dark in either theme', () => {
        for (const source of darkDisplaySources) {
            expect(source).toContain('data-surface-theme="dark"');
        }
    });
});
