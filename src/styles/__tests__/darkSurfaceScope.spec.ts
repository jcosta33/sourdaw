import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { readStylesheet } from '../testing/readStylesheet';
import { contrastRatio, mix, readThemeToken } from '../testing/themeTokens';

const tokensStylesheet = readStylesheet('src/styles/tokens.css').replaceAll(/\/\*[\s\S]*?\*\//gu, '');

const launchScreenSource = readFileSync(
    resolve(process.cwd(), 'src/modules/WorkspaceShell/presentations/views/LaunchScreen.tsx'),
    'utf8'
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

const LAUNCH_CANVAS_BASE = '#0b0c0e';
const LAUNCH_CANVAS_GLOW_PEAK = mix('#d97706', LAUNCH_CANVAS_BASE, 0.1);

const REQUIRED_TOKENS = [
    '--color-foreground',
    '--color-muted-foreground',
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

    it('keeps text, choice, and accent tokens at 4.5:1 or higher on the launch canvas', () => {
        for (const token of TEXT_CONTRAST_TOKENS) {
            const color = resolveScopedToken(token);
            expect(contrastRatio(color, LAUNCH_CANVAS_BASE), `${token} on base`).toBeGreaterThanOrEqual(4.5);
            expect(contrastRatio(color, LAUNCH_CANVAS_GLOW_PEAK), `${token} on glow peak`).toBeGreaterThanOrEqual(4.5);
        }
    });

    it('keeps focus ring tokens at 3:1 or higher on the launch canvas', () => {
        for (const token of FOCUS_CONTRAST_TOKENS) {
            const color = resolveScopedToken(token);
            expect(contrastRatio(color, LAUNCH_CANVAS_BASE), `${token} on base`).toBeGreaterThanOrEqual(3);
            expect(contrastRatio(color, LAUNCH_CANVAS_GLOW_PEAK), `${token} on glow peak`).toBeGreaterThanOrEqual(3);
        }
    });

    it('is applied to the LaunchScreen canvas', () => {
        expect(launchScreenSource).toContain('data-surface-theme="dark"');
    });
});
