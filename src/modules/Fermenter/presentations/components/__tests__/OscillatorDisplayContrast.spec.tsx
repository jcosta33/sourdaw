import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { contrastRatio, readThemeToken, THEMES, type Theme } from '../../../../../styles/testing/themeTokens';
import { DEFAULT_PATCH } from '../../../models/FermenterPatch';
import { OscillatorDisplay } from '../OscillatorDisplay';

/** The theme colour a `text-…` or `bg-…` class of an element names. */
function tokenOf(element: Element | null | undefined, prefix: 'text' | 'bg'): string {
    const names = Array.from(element?.classList ?? []).filter((name) => name.startsWith(`${prefix}-`));
    const token = names.map((name) => `--color-${name.slice(prefix.length + 1)}`).find(isColor);
    if (token === undefined) {
        throw new Error(`no ${prefix} colour among ${names.join(' ')}`);
    }
    return token;
}

function isColor(token: string): boolean {
    try {
        return readThemeToken('dark', token).startsWith('#');
    } catch {
        return false;
    }
}

function renderDisplay() {
    // Two unison voices, so that the right label prints too.
    const patch = { ...DEFAULT_PATCH, unisonVoices: 2 };
    render(<OscillatorDisplay deviceId="fermenter-contrast" patch={patch} onParam={() => {}} />);
    const well = screen.getByRole('img').parentElement;
    return { well, layer: screen.getByText('Layer 1'), engine: screen.getByText('Wavetable') };
}

const onGround = (theme: Theme, token: string) =>
    contrastRatio(readThemeToken(theme, token), readThemeToken(theme, '--color-screen'));

describe('Oscillator picture colours', () => {
    it('stands on the ground the other screens have', () => {
        const { well } = renderDisplay();

        expect(well).toHaveClass('daw-screen');
    });

    it.each(THEMES)('keeps its words readable in the %s theme', (theme) => {
        const { layer, engine } = renderDisplay();
        const voices = screen.getByText(/^2 voices,/u);

        for (const word of [layer, engine, voices]) {
            expect(onGround(theme, tokenOf(word, 'text'))).toBeGreaterThanOrEqual(4.5);
        }
        expect(tokenOf(layer, 'text')).toBe('--color-device-fermenter');
    });

    it.each(THEMES)('keeps the front line and the drawn keys at 3 to 1 in the %s theme', (theme) => {
        for (const token of ['--color-device-fermenter', '--color-choice-idle', '--color-choice']) {
            expect(onGround(theme, token)).toBeGreaterThanOrEqual(3);
        }
    });

    it('has a light ground in the light theme', () => {
        expect(contrastRatio(readThemeToken('light', '--color-screen'), '#000000')).toBeGreaterThan(10);
    });

    it('gives the keys the ground of the picture, so no line shows through them', () => {
        renderDisplay();
        const group = screen.getByRole('group', { name: 'Oscillator waveform' });

        expect(tokenOf(group.parentElement, 'bg')).toBe('--color-screen');
    });
});
