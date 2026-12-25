/**
 * The Envelopes tab's text and lines, measured from the classes it renders and the shipped tokens: the pictures'
 * on the screen's ground, the rest on both ends of the faceplate's gradient.
 */
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { contrastRatio, readThemeToken, type Theme, THEMES } from '#/styles/testing/themeTokens';

import { EnvelopeSection } from '../EnvelopeSection';
import { LfoSection } from '../LfoSection';

const PLATE_ENDS = ['--surface-plate-top', '--surface-base'];

const color = (theme: Theme, name: string) => readThemeToken(theme, `--color-${name}`);

function renderTab(): HTMLElement {
    const { container } = render(
        <>
            <EnvelopeSection
                ampA={0.01}
                ampD={0.2}
                ampS={0.7}
                ampR={0.3}
                filterA={0.02}
                filterD={0.4}
                filterS={0.5}
                filterR={0.6}
                onAmpChange={vi.fn()}
                onFilterChange={vi.fn()}
                readPatchValue={() => 0}
            />
            <LfoSection
                rate={2}
                shape={0}
                pitchAmount={0.25}
                filterAmount={0}
                onRateChange={vi.fn()}
                onShapeChange={vi.fn()}
                onPitchAmountChange={vi.fn()}
                onFilterAmountChange={vi.fn()}
            />
        </>
    );
    return container;
}

describe.each(THEMES)('Envelopes tab contrast in the %s theme', (theme) => {
    it('keeps the words on the pictures at 4.5:1 and their lines at 3:1', () => {
        const container = renderTab();
        const envelope = within(container.querySelector<HTMLElement>('[data-envelope-display]')!);
        const lfo = within(container.querySelector<HTMLElement>('[data-lfo-display]')!);
        const words = [
            [envelope.getByText('Amp'), 'device-fermenter'],
            [envelope.getByText('Filter'), 'screen-label'],
            [envelope.getByText('Sustain').parentElement!, 'screen-label'],
            [lfo.getByText('Sine, 2.0 Hz'), 'device-fermenter'],
            [lfo.getByText('1 s'), 'screen-label'],
        ] as const;

        for (const [word, token] of words) {
            expect(word).toHaveClass(`text-${token}`);
            expect(contrastRatio(color(theme, token), color(theme, 'screen'))).toBeGreaterThanOrEqual(4.5);
        }
        for (const line of ['device-fermenter', 'screen-reference']) {
            expect(contrastRatio(color(theme, line), color(theme, 'screen')), line).toBeGreaterThanOrEqual(3);
        }
    });

    it('keeps the group names, knob names and values readable', () => {
        renderTab();
        const words = [
            [screen.getByRole('heading', { name: 'Amp envelope' }), 'text-primary'],
            [screen.getByRole('heading', { name: 'LFO' }), 'text-primary'],
            [screen.getByText('Rate'), 'text-tertiary'],
            [screen.getByText('+25%'), 'text-primary'],
        ] as const;

        for (const [word, token] of words) {
            expect(word).toHaveClass(`text-${token}`);
            for (const end of PLATE_ENDS) {
                expect(contrastRatio(color(theme, token), readThemeToken(theme, end)), end).toBeGreaterThanOrEqual(4.5);
            }
        }
    });
});
