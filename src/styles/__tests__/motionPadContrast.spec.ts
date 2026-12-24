import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { compile } from 'tailwindcss';
import { describe, expect, it } from 'vitest';

import { contrastRatio, mix, readThemeToken, THEMES, type Theme } from '../testing/themeTokens';

/** The crosshair is the dot's lavender at the opacity the motion pad paints it. */
const CROSSHAIR_ALPHA = 0.3;

function contrastOnScreen(theme: Theme, name: string): number {
    return contrastRatio(readThemeToken(theme, name), readThemeToken(theme, '--color-screen'));
}

const stylesDirectory = resolve(process.cwd(), 'src/styles');
const tailwindStylesheet = resolve(process.cwd(), 'node_modules/tailwindcss/index.css');
const compiler = await compile(readFileSync(resolve(stylesDirectory, 'main.css'), 'utf8'), {
    base: stylesDirectory,
    loadStylesheet: (id, base) => {
        const path = id === 'tailwindcss' ? tailwindStylesheet : resolve(base, id);
        return Promise.resolve({ path, base: dirname(path), content: readFileSync(path, 'utf8') });
    },
});

const pad = readFileSync(resolve(process.cwd(), 'src/modules/Fermenter/presentations/components/XYPad.tsx'), 'utf8');
const dotClasses = (/data-pad-puck\s+className="([^"]+)"/u.exec(pad)?.[1] ?? '').split(' ');
const LIGHT_ONLY = '[:root.light_&]:';

/** Whether the dot's classes, compiled, leave it a shadow in one theme. */
function dotCastsHalo(theme: Theme): boolean {
    const resting = dotClasses.filter((name) => !name.includes(':'));
    const lightOnly = dotClasses.filter((name) => name.startsWith(LIGHT_ONLY));
    const applied = theme === 'light' ? [...resting, ...lightOnly] : resting;
    const css = compiler.build(dotClasses);
    const rules = applied.map((name) => {
        const selector = `.${name.replaceAll(/[^\w-]/gu, (character) => `\\${character}`)}`;
        const start = css.indexOf(`${selector} {`);
        return start === -1 ? '' : css.slice(start, css.indexOf('\n  }', start));
    });
    // A theme's own rule is the more specific one, so it has the last word.
    const shadows = rules.flatMap((rule) => Array.from(rule.matchAll(/--tw-shadow: ([^;]+);/gu), (match) => match[1]));
    return shadows.length > 0 && shadows.at(-1) !== '0 0 #0000';
}

describe("Fermenter's motion pad on a device screen", () => {
    it('gives the dot its halo in the dark theme and takes it off in the light theme', () => {
        expect(dotCastsHalo('dark')).toBe(true);
        expect(dotCastsHalo('light')).toBe(false);
    });

    it.each(THEMES)('keeps its two labels readable in the %s theme', (theme) => {
        expect(contrastOnScreen(theme, '--color-screen-label')).toBeGreaterThanOrEqual(4.5);
    });

    it.each(THEMES)('shows the dot that carries the position in the %s theme', (theme) => {
        expect(contrastOnScreen(theme, '--color-accent-lavender')).toBeGreaterThanOrEqual(3);
    });

    // The dot carries the position and the crosshair only helps, so these lines stay fainter than 3:1.
    it.each([
        ['dark', 1.6],
        ['light', 1.5],
    ] as const)('draws the crosshair faintly in the %s theme, at %s to 1', (theme, ratio) => {
        const screen = readThemeToken(theme, '--color-screen');
        const line = mix(readThemeToken(theme, '--color-accent-lavender'), screen, CROSSHAIR_ALPHA);

        expect(contrastRatio(line, screen)).toBeCloseTo(ratio, 1);
    });
});
