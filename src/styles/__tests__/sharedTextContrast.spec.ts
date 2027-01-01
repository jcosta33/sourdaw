import { describe, expect, it } from 'vitest';

import { contrastRatio, readThemeToken, THEMES } from '../testing/themeTokens';

const WCAG_TEXT_MINIMUM = 4.5;

// The sheets a shared label sits on: a dialog's own sheet, a panel's card and the surface beneath it.
const SURFACE_TOKENS = ['--surface-dialog', '--color-bg-panel', '--surface-base'] as const;

// Text drawn by shared DAW parts: the eyebrow label and detail of a dialog section (`--color-text-tertiary`),
// and the label of an unchosen choice (`--color-choice-idle`).
const SHARED_TEXT_TOKENS = ['--color-text-tertiary', '--color-choice-idle'] as const;

// The dark grounds a resting name stands on: a recessed row or card, an empty state, the plates and cards of the
// side panel and arrangement, a floating device window and a dialog.
const NAME_GROUND_TOKENS = [
    '--color-recess-floor',
    '--color-bg-recess',
    '--surface-base',
    '--color-surface-panel',
    '--surface-plate-top',
    '--surface-raised',
    '--surface-overlay',
    '--surface-dialog',
] as const;

describe('name tone contrast (dark theme)', () => {
    it.each(NAME_GROUND_TOKENS)('keeps --color-text-name at 4.5:1 or more on %s', (groundToken) => {
        const name = readThemeToken('dark', '--color-text-name');

        expect(contrastRatio(name, readThemeToken('dark', groundToken))).toBeGreaterThanOrEqual(WCAG_TEXT_MINIMUM);
    });
});

describe.each(THEMES)('shared text contrast (%s theme)', (theme) => {
    it.each(
        SHARED_TEXT_TOKENS.flatMap((labelToken) =>
            SURFACE_TOKENS.map((surfaceToken) => [labelToken, surfaceToken] as const)
        )
    )('keeps %s at 4.5:1 or more on %s', (labelToken, surfaceToken) => {
        const label = readThemeToken(theme, labelToken);

        expect(contrastRatio(label, readThemeToken(theme, surfaceToken))).toBeGreaterThanOrEqual(WCAG_TEXT_MINIMUM);
    });
});
