import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { contrastRatio, mix, readThemeToken, THEMES } from '../testing/themeTokens';

const WCAG_TEXT_MINIMUM = 4.5;

const SOFT_LABEL_TOKENS = [
    '--color-state-success',
    '--color-accent-mint',
    '--color-accent-peach',
    '--color-accent-cyan',
    '--color-accent-lavender',
] as const;

const SHEET_TOKENS = ['--surface-base', '--surface-default', '--surface-plate-top'] as const;

const deviceEditorsSource = readFileSync(
    resolve(process.cwd(), 'src/modules/WorkspaceShell/presentations/views/appShell/deviceEditors.tsx'),
    'utf8'
);

const deviceAccentTokens = Array.from(
    deviceEditorsSource.matchAll(/labelColor: 'text-\[var\((--[\w-]+)\)\]'/gu),
    (match) => match[1] ?? ''
);

it('reads the accents the window titles are written in', () => {
    expect(deviceAccentTokens).not.toEqual([]);
});

describe.each(THEMES)('soft label and window title contrast (%s theme)', (theme) => {
    const share = Number.parseFloat(readThemeToken(theme, '--label-soft-share')) / 100;

    it.each(SOFT_LABEL_TOKENS.flatMap((label) => SHEET_TOKENS.map((sheet) => [label, sheet] as const)))(
        'keeps a soft %s label at 4.5:1 or more on %s',
        (labelToken, sheetToken) => {
            const sheet = readThemeToken(theme, sheetToken);
            const label = mix(readThemeToken(theme, labelToken), sheet, share);

            expect(contrastRatio(label, sheet)).toBeGreaterThanOrEqual(WCAG_TEXT_MINIMUM);
        }
    );

    it.each(deviceAccentTokens)('keeps a %s window title at 4.5:1 or more', (accentToken) => {
        const titleRow = readThemeToken(theme, '--color-window-title-row');

        expect(contrastRatio(readThemeToken(theme, accentToken), titleRow)).toBeGreaterThanOrEqual(WCAG_TEXT_MINIMUM);
    });
});
