import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { compile } from 'tailwindcss';
import { describe, expect, it } from 'vitest';

import { contrastRatio, mix, readThemeToken, THEMES, type Theme } from '../testing/themeTokens';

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

const pad = readFileSync(
    resolve(process.cwd(), 'src/modules/Fermenter/presentations/components/PadArtwork.tsx'),
    'utf8'
);
// The labels are the motion pad's own; the artwork they sit on is shared with the other pads.
const motionPad = readFileSync(
    resolve(process.cwd(), 'src/modules/Fermenter/presentations/components/XYPad.tsx'),
    'utf8'
);
function classesAfter(marker: RegExp, source = pad): string[] {
    const classes = new RegExp(`${marker.source}([^"']+)["']`, 'u').exec(source)?.[1];
    if (classes === undefined) {
        throw new Error(`The pad has no classes after ${marker.source}`);
    }
    return classes.split(' ');
}

const displayClasses = classesAfter(/PAD_SCREEN_CLASS_NAME =\s*'/u);
const dotClasses = classesAfter(/ PAD_PUCK_CLASS_NAME =\s*'/u);
const haloClasses = classesAfter(/data-pad-halo\s+className="/u);
const crosshairClasses = (['x', 'y'] as const).map((axis) =>
    classesAfter(new RegExp(`data-pad-crosshair="${axis}"\\s+className="`, 'u'))
);
const labelClasses = classesAfter(/const LABEL_CLASS =\s*'/u, motionPad);
const LIGHT_ONLY = '[:root.light_&]:';
const FORCED_ONLY = 'forced-colors:';

/** One property's value from the classes' compiled rules, as one theme applies them. */
function declared(classes: readonly string[], property: string, theme: Theme): string | undefined {
    // A colon inside parentheses names a value's type, as in `shadow-(color:--name)`, not a variant.
    const resting = classes.filter((name) => !name.replaceAll(/\([^)]*\)/gu, '').includes(':'));
    const lightOnly = classes.filter((name) => name.startsWith(LIGHT_ONLY));
    // A theme's own rule is the more specific one, so it has the last word.
    const applied = theme === 'light' ? [...resting, ...lightOnly] : resting;
    const css = compiler.build([...classes]);
    const values = applied.flatMap((name) => {
        const selector = `.${name.replaceAll(/[^\w-]/gu, (character) => `\\${character}`)}`;
        const start = css.indexOf(`${selector} {`);
        const rule = start === -1 ? '' : css.slice(start, css.indexOf('\n  }', start));
        return Array.from(rule.matchAll(new RegExp(`(?<![\\w-])${property}: ([^;]+);`, 'gu')), (match) => match[1]);
    });
    return values.at(-1);
}

/** The colour token a part is filled with, and how opaque, read off its own classes. */
function fillOf(classes: readonly string[], theme: Theme): { token: string; alpha: number } {
    const fill = declared(classes, 'background-color', theme) ?? '';
    const token = /var\((--color-[\w-]+)\)/u.exec(fill)?.[1];
    if (token === undefined) {
        throw new Error(`No theme colour fills ${classes.join(' ')} in the ${theme} theme`);
    }
    const percent = /([\d.]+)%/u.exec(fill)?.[1];
    return { token, alpha: percent === undefined ? 1 : Number(percent) / 100 };
}

/** The system colour the classes paint once forced colours replace the theme's. */
function forcedFill(classes: readonly string[]): string | undefined {
    const forced = classes.filter((name) => name.startsWith(FORCED_ONLY));
    return declared(
        forced.map((name) => name.slice(FORCED_ONLY.length)),
        'background-color',
        'dark'
    );
}

/** Whether the halo's classes, compiled, leave it a shadow in one theme. */
function dotCastsHalo(theme: Theme): boolean {
    const shadow = declared(haloClasses, '--tw-shadow', theme);
    return shadow !== undefined && shadow !== '0 0 #0000';
}

describe("Fermenter's motion pad on a device screen", () => {
    it('gives the dot its halo in the dark theme and takes it off in the light theme', () => {
        expect(dotCastsHalo('dark')).toBe(true);
        expect(dotCastsHalo('light')).toBe(false);
    });

    it.each(THEMES)('keeps its two labels readable in the %s theme', (theme) => {
        expect(contrastOnScreen(theme, '--color-screen-label')).toBeGreaterThanOrEqual(4.5);
    });

    it.each(THEMES)('softens the patch under each label in the %s theme with the screen colour', (theme) => {
        expect(declared(labelClasses, '--tw-shadow', theme)).toContain('0 0 4px 3px');
        expect(declared(labelClasses, '--tw-shadow-color', theme)).toContain('var(--color-screen)');
    });

    it.each(THEMES)('fills the display with its own ground in the %s theme', (theme) => {
        expect(fillOf(displayClasses, theme)).toEqual({ token: '--color-screen', alpha: 1 });
    });

    it.each(THEMES)('shows the dot that carries the position in the %s theme', (theme) => {
        const fill = fillOf(dotClasses, theme);

        expect(fill.alpha).toBe(1);
        expect(contrastOnScreen(theme, fill.token)).toBeGreaterThanOrEqual(3);
    });

    it('keeps the dot and the crosshair filled in forced colours', () => {
        for (const part of [dotClasses, ...crosshairClasses]) {
            expect(forcedFill(part)).toBe('CanvasText');
        }
    });

    // The dot carries the position and the crosshair only helps, so these lines stay fainter than 3:1.
    it.each([
        ['dark', 1.6],
        ['light', 1.6],
    ] as const)('draws the crosshair faintly in the %s theme, at %s to 1', (theme, ratio) => {
        const screen = readThemeToken(theme, '--color-screen');
        for (const part of crosshairClasses) {
            const { token, alpha } = fillOf(part, theme);
            const line = mix(readThemeToken(theme, token), screen, alpha);

            expect(contrastRatio(line, screen)).toBeCloseTo(ratio, 1);
        }
    });
});

/** A part's compiled rule for the one class that holds every fragment. */
function ruleWith(classes: readonly string[], ...fragments: readonly string[]): { rule: string; at: number } {
    const name = classes.find((candidate) => fragments.every((fragment) => candidate.includes(fragment)));
    if (name === undefined) {
        throw new Error(`No class holds ${fragments.join(' and ')} among ${classes.join(' ')}`);
    }
    const css = compiler.build([...classes]);
    // A group variant writes the class last inside `:is(…)`, under its media query when it has one.
    const at = css.indexOf(`.${name.replaceAll(/[^\w-]/gu, (character) => `\\${character}`)}) {`);
    let rule = '';
    if (at !== -1) {
        rule = css.slice(css.lastIndexOf('\n', at), css.indexOf('}', at));
    }
    return { rule: `${enclosingQuery(css, at)}${rule}`, at };
}

/** The media query still open at a place in the stylesheet, or nothing. */
function enclosingQuery(css: string, at: number): string {
    const start = css.lastIndexOf('@media', at);
    if (at === -1 || start === -1) {
        return '';
    }
    const since = css.slice(start, at);
    const open = since.split('{').length - since.split('}').length;
    return open > 0 ? since.slice(0, since.indexOf('{')) : '';
}

const slider = readFileSync(
    resolve(process.cwd(), 'src/modules/Fermenter/presentations/components/PadAxisSlider.tsx'),
    'utf8'
);

describe("the crosshair of a pad whose slider has the keyboard's focus", () => {
    // X moves the upright line and Y the level one.
    const lines = [
        ['X', crosshairClasses[0] ?? [], 'horizontal', 'vertical'],
        ['Y', crosshairClasses[1] ?? [], 'vertical', 'horizontal'],
    ] as const;

    it('finds the pad and each slider by what the rules name', () => {
        expect(displayClasses).toContain('group/pad');
        expect(slider).toContain('aria-orientation={orientation}');
    });

    it.each(lines)('draws the %s line at the full accent colour', (_axis, classes, own, other) => {
        const { rule } = ruleWith(classes, 'group-has-', ':bg-accent-lavender');

        expect(rule).toContain(':where(.group\\/pad):has(');
        expect(rule).toContain(`[aria-orientation=${own}]:focus-visible`);
        expect(rule).not.toContain(other);
        expect(rule).toContain('background-color: var(--color-accent-lavender);');
    });

    it.each(lines)('paints the %s line in Highlight under forced colours', (_axis, classes, own) => {
        const forced = ruleWith(classes, 'forced-colors:group-has-');

        expect(forced.rule).toContain('@media (forced-colors: active)');
        expect(forced.rule).toContain(`[aria-orientation=${own}]:focus-visible`);
        expect(forced.rule).toContain('background-color: Highlight;');
        // Of two rules of equal weight the later one paints, so this one has to follow the accent's.
        expect(forced.at).toBeGreaterThan(ruleWith(classes, 'group-has-', ':bg-accent-lavender').at);
    });
});
