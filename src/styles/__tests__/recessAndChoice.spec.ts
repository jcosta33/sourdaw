/**
 * The shared recess and seam, and the two colours that say which of several is chosen.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { compile } from 'tailwindcss';
import { describe, expect, it } from 'vitest';

import { readStylesheet } from '../testing/readStylesheet';
import { surfaceBackdrops } from '../testing/surfaceBackdrops';
import { contrastRatio, mix, readThemeToken, THEMES } from '../testing/themeTokens';

// Where a choice that was not taken lies: a sheet, from its lit top to its base, a raised header or the control strip.
const SHEETS = ['--surface-base', '--surface-default', '--surface-plate-top', '--surface-raised'] as const;

// Every sheet and well a checkbox or radio can sit on; `--color-bg-recess` is a well, as a field is.
const BOX_GROUNDS = [...SHEETS, '--surface-overlay', '--surface-dialog', '--color-bg-recess'] as const;

describe('choice edge', () => {
    it.each(THEMES)('shows the line round an empty box at 3:1 on every ground it sits on (%s)', (theme) => {
        const line = readThemeToken(theme, '--color-choice-edge');

        const short = BOX_GROUNDS.filter((ground) => contrastRatio(line, readThemeToken(theme, ground)) < 3);

        expect(short).toEqual([]);
    });
});

describe('choice colours', () => {
    it('tells the chosen label from the others at 3:1 in dark', () => {
        const ratio = contrastRatio(
            readThemeToken('dark', '--color-choice'),
            readThemeToken('dark', '--color-choice-idle')
        );

        expect(ratio).toBeGreaterThanOrEqual(3);
    });

    // The light mockup names both colours and they are 2.66:1 apart. The chosen key is told by its recess,
    // whose edge is measured below, and no idle value holds 4.5:1 on the control strip and 3:1 from the chosen one.
    it("takes light's two label colours from the mockup", () => {
        expect(readThemeToken('light', '--color-choice')).toBe('#14110f');
        expect(readThemeToken('light', '--color-choice-idle')).toBe('#5f5750');
    });

    // The pressed-in shape carries the difference. Its two inner shadows lie over each other on the top edge.
    // Not covered: the 3px band above a key in the control strip, which the strip darkens with its own top
    // border and inset shadow. In Chrome the edge is only about 2.1:1 against that band.
    it("shows the recess's top edge at 3:1 in light against the floor, the sheet and the strip", () => {
        const shadow = readThemeToken('light', '--shadow-recess');
        const inner = Array.from(shadow.matchAll(/inset [^,]*? rgba\((\d+), (\d+), (\d+), (\d*\.?\d+)\)/gu));
        expect(inner).toHaveLength(2);
        const floor = readThemeToken('light', '--color-recess-floor');
        const edge = inner.reduce((under, [, red, green, blue, alpha]) => {
            const hex = [red, green, blue].map((channel) => Number(channel).toString(16).padStart(2, '0')).join('');
            return mix(`#${hex}`, under, Number(alpha));
        }, floor);
        const grounds = [
            floor,
            ...SHEETS.map((ground) => readThemeToken('light', ground)),
            ...surfaceBackdrops('light', 'daw-control-strip'),
        ];

        expect(grounds.filter((ground) => contrastRatio(edge, ground) < 3)).toEqual([]);
    });

    it.each(THEMES)('keeps an idle label readable on every ground it lies on (%s)', (theme) => {
        const idle = readThemeToken(theme, '--color-choice-idle');
        const grounds = [
            ...[...SHEETS, '--color-key-hover-bottom'].map((ground) => readThemeToken(theme, ground)),
            ...surfaceBackdrops(theme, 'daw-control-strip'),
        ];

        const short = grounds.filter((ground) => contrastRatio(idle, ground) < 4.5);

        expect(short).toEqual([]);
    });

    it.each(THEMES)('keeps the chosen label readable on the recess floor (%s)', (theme) => {
        const ratio = contrastRatio(
            readThemeToken(theme, '--color-choice'),
            readThemeToken(theme, '--color-recess-floor')
        );

        expect(ratio).toBeGreaterThanOrEqual(4.5);
    });
});

describe('choice fill', () => {
    it.each([
        { theme: 'dark', fill: 'rgb(255 238 214 / 0.06)', hover: 'rgb(255 238 214 / 0.03)' },
        { theme: 'light', fill: 'rgb(60 40 20 / 0.08)', hover: 'rgb(60 40 20 / 0.04)' },
    ] as const)('fills the chosen one quietly, and half as much under the pointer ($theme)', (expected) => {
        expect(readThemeToken(expected.theme, '--color-choice-fill')).toBe(expected.fill);
        expect(readThemeToken(expected.theme, '--color-choice-fill-hover')).toBe(expected.hover);
    });
});

const stylesDirectory = resolve(process.cwd(), 'src/styles');
const tailwindStylesheet = resolve(process.cwd(), 'node_modules/tailwindcss/index.css');

const compiler = await compile(readStylesheet('src/styles/main.css'), {
    base: stylesDirectory,
    loadStylesheet: (id, base) => {
        const path = id === 'tailwindcss' ? tailwindStylesheet : resolve(base, id);
        return Promise.resolve({ path, base: dirname(path), content: readFileSync(path, 'utf8') });
    },
});
const css = compiler.build(['daw-recess', 'daw-flush', 'daw-screen']);

function bodyOf(utility: string): string {
    const body = new RegExp(`\\.${utility} \\{([^}]*)\\}`, 'u').exec(css)?.[1];
    if (body === undefined) {
        throw new Error(`Tailwind emitted no rule for ${utility}`);
    }
    return body;
}

describe('recess and seam', () => {
    it.each([
        ['daw-recess', '--shadow-recess'],
        ['daw-flush', '--shadow-seam'],
    ])('draws %s with %s under a Tailwind ring', (utility, token) => {
        const body = bodyOf(utility);

        expect(body).toContain(`--tw-shadow: var(${token});`);
        expect(body).toMatch(/box-shadow:[^;]*var\(--tw-ring-shadow, 0 0 #0000\), var\(--tw-shadow\);/u);
    });

    it('edges a device screen with a dark line on all four sides in dark, and leaves it the recess in light', () => {
        const shadows = Array.from(bodyOf('daw-screen').matchAll(/--tw-shadow: ([^;]+);/gu), (match) => match[1]);
        expect(shadows.at(-1)).toBe('var(--shadow-screen)');

        // The only light line is then the one the shared recess draws below.
        expect(readThemeToken('dark', '--shadow-screen')).toBe(
            'inset 0 0 0 1px var(--color-shadow-edge), var(--shadow-recess)'
        );
        expect(readThemeToken('dark', '--color-shadow-edge')).toMatch(/^rgba\(0, 0, 0, /u);
        expect(readThemeToken('light', '--shadow-screen')).toBe(readThemeToken('light', '--shadow-recess'));
    });

    it('gives the recess its floor and the seam no fill', () => {
        expect(bodyOf('daw-recess')).toContain('background-color: var(--color-recess-floor);');
        expect(bodyOf('daw-flush')).not.toContain('background');
    });
});
