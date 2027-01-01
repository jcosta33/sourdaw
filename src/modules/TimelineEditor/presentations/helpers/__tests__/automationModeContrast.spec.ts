import { describe, expect, it } from 'vitest';

import { alphaOf, contrastRatio, mix, mixInOklab, readThemeToken } from '#/styles/testing/themeTokens';

import { AUTOMATION_MODE_CONFIG } from '../automationViewHelpers';

const WCAG_TEXT_MINIMUM = 4.5;

const SHARE_TOKEN = '--automation-mode-text-share';

const MIXED_WITH_WHITE = /^color-mix\(in oklch, var\((--[\w-]+)\) var\((--[\w-]+)\), white\)$/u;

const MODES = ['read', 'touch', 'latch', 'write'] as const;

// A mix with white keeps the colour's hue, so OKLab gives the same colour as the OKLCH mix the browser does.
function labelColourInLight(textColor: string): string {
    const [, colourToken, shareToken] = MIXED_WITH_WHITE.exec(textColor) ?? [];
    if (colourToken === undefined || shareToken !== SHARE_TOKEN) {
        throw new Error(`Expected a colour mixed with white by ${SHARE_TOKEN}, received ${textColor}`);
    }
    return mixInOklab(readThemeToken('light', colourToken), '#ffffff', alphaOf('light', `(${shareToken})`));
}

function lightGrounds(): Record<string, string> {
    const raised = readThemeToken('light', '--color-surface-raised');
    const base = readThemeToken('light', '--color-surface-base');

    return {
        'the automation track row': mix(raised, base, 0.5),
        'the bottom panel cell': readThemeToken('light', '--color-surface-well'),
    };
}

describe('automation mode label contrast', () => {
    it.each(MODES)('keeps the %s label at 4.5:1 or more in the light theme', (mode) => {
        const label = labelColourInLight(AUTOMATION_MODE_CONFIG[mode].textColor);

        for (const [name, ground] of Object.entries(lightGrounds())) {
            expect(contrastRatio(label, ground), `${mode} on ${name}`).toBeGreaterThanOrEqual(WCAG_TEXT_MINIMUM);
        }
    });

    it('keeps 70% of the mode colour in the dark theme', () => {
        expect(readThemeToken('dark', SHARE_TOKEN)).toBe('70%');
    });
});
