/**
 * The shared recess and seam, and the two colours that say which of several is chosen.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { compile } from 'tailwindcss';
import { describe, expect, it } from 'vitest';

import { contrastRatio, readThemeToken, THEMES } from '../testing/themeTokens';

// Where a choice that was not taken lies: a sheet, from its lit top to its base, or a raised header.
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
    it.each(THEMES)('tells the chosen one from the others at 3:1 (%s)', (theme) => {
        const ratio = contrastRatio(
            readThemeToken(theme, '--color-choice'),
            readThemeToken(theme, '--color-choice-idle')
        );

        expect(ratio).toBeGreaterThanOrEqual(3);
    });

    it.each(THEMES)('keeps an idle label readable on every ground it lies on (%s)', (theme) => {
        const idle = readThemeToken(theme, '--color-choice-idle');
        const grounds = [...SHEETS, '--color-key-hover-bottom'].map((ground) => readThemeToken(theme, ground));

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
        { theme: 'dark', fill: 'rgba(255, 238, 214, 0.06)', hover: 'rgba(255, 238, 214, 0.03)' },
        { theme: 'light', fill: 'rgba(60, 40, 20, 0.08)', hover: 'rgba(60, 40, 20, 0.04)' },
    ] as const)('fills the chosen one quietly, and half as much under the pointer ($theme)', (expected) => {
        expect(readThemeToken(expected.theme, '--color-choice-fill')).toBe(expected.fill);
        expect(readThemeToken(expected.theme, '--color-choice-fill-hover')).toBe(expected.hover);
    });
});

const stylesDirectory = resolve(process.cwd(), 'src/styles');
const tailwindStylesheet = resolve(process.cwd(), 'node_modules/tailwindcss/index.css');

const compiler = await compile(readFileSync(resolve(stylesDirectory, 'main.css'), 'utf8'), {
    base: stylesDirectory,
    loadStylesheet: (id, base) => {
        const path = id === 'tailwindcss' ? tailwindStylesheet : resolve(base, id);
        return Promise.resolve({ path, base: dirname(path), content: readFileSync(path, 'utf8') });
    },
});
const css = compiler.build(['daw-recess', 'daw-flush']);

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

    it('gives the recess its floor and the seam no fill', () => {
        expect(bodyOf('daw-recess')).toContain('background-color: var(--color-recess-floor);');
        expect(bodyOf('daw-flush')).not.toContain('background');
    });
});
