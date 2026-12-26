/**
 * The Filter tab's text and marks, measured from the classes it renders and the shipped tokens: the picture's on
 * the screen's ground, the type keys' on both ends of the faceplate's gradient and on the chosen key's fill.
 */
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { contrastRatio, mix, readThemeToken, type Theme, THEMES } from '#/styles/testing/themeTokens';

import { DEFAULT_PATCH } from '../../../models/FermenterPatch';
import { FilterSection } from '../FilterSection';

const PLATE_ENDS = ['--surface-plate-top', '--surface-base'];

function renderSection(model: number): HTMLElement {
    const { container } = render(
        <FilterSection
            model={model}
            cutoff={DEFAULT_PATCH.filterCutoff}
            resonance={DEFAULT_PATCH.filterResonance}
            mode={DEFAULT_PATCH.filterMode}
            envAmount={DEFAULT_PATCH.filterEnvAmount}
            drive={DEFAULT_PATCH.filterDrive}
            keytrack={DEFAULT_PATCH.filterKeytrack}
            onModelChange={vi.fn()}
            onCutoffChange={vi.fn()}
            onResonanceChange={vi.fn()}
            onModeChange={vi.fn()}
            onEnvAmountChange={vi.fn()}
            onDriveChange={vi.fn()}
            onKeytrackChange={vi.fn()}
            readPatchValue={() => 0}
        />
    );
    return container.querySelector<HTMLElement>('[data-filter-display]')!;
}

/** An `rgba` tint token over an opaque ground. */
function over(theme: Theme, token: string, ground: string): string {
    const [red = 0, green = 0, blue = 0, alpha = 1] = (readThemeToken(theme, token).match(/[\d.]+/gu) ?? []).map(
        Number
    );
    const hex = [red, green, blue].map((channel) => channel.toString(16).padStart(2, '0')).join('');
    return mix(`#${hex}`, ground, alpha);
}

const color = (theme: Theme, name: string) => readThemeToken(theme, `--color-${name}`);

describe.each(THEMES)('Filter tab contrast in the %s theme', (theme) => {
    it('keeps the words on the picture at 4.5:1 and its line at 3:1', () => {
        const picture = renderSection(2);
        const words = [
            [within(picture).getByText('Diode'), 'device-fermenter'],
            [within(picture).getByText('Self-oscillating'), 'screen-label'],
            [within(picture).getByText('5.0 kHz, resonance 1.0'), 'screen-label'],
            [within(picture).getByText('1 kHz'), 'screen-label'],
        ] as const;

        expect(picture).toHaveClass('daw-screen');
        for (const [word, token] of words) {
            expect(word).toHaveClass(`text-${token}`);
            expect(contrastRatio(color(theme, token), color(theme, 'screen'))).toBeGreaterThanOrEqual(4.5);
        }
        expect(contrastRatio(color(theme, 'device-fermenter'), color(theme, 'screen'))).toBeGreaterThanOrEqual(3);
    });

    it('keeps a dimmed chosen type and the other types readable', () => {
        renderSection(1);
        const chosen = screen.getByRole('button', { name: 'Low Pass' }).firstElementChild;

        expect(chosen).toHaveClass('text-text-tertiary');
        expect(screen.getByRole('button', { name: 'High Pass' })).toHaveClass('text-choice-idle');
        for (const end of PLATE_ENDS) {
            const plate = readThemeToken(theme, end);
            const filled = over(theme, '--color-choice-fill', plate);
            expect(contrastRatio(color(theme, 'text-tertiary'), filled), end).toBeGreaterThanOrEqual(4.5);
            expect(contrastRatio(color(theme, 'choice-idle'), plate), end).toBeGreaterThanOrEqual(4.5);
        }
    });

    it('keeps the group names, knob names and values readable', () => {
        renderSection(0);
        const words = [
            [screen.getByRole('heading', { name: 'Movement' }), 'text-primary'],
            [screen.getByText('Envelope'), 'text-tertiary'],
            [screen.getByText('+50%'), 'text-primary'],
        ] as const;

        for (const [word, token] of words) {
            expect(word).toHaveClass(`text-${token}`);
            for (const end of PLATE_ENDS) {
                expect(contrastRatio(color(theme, token), readThemeToken(theme, end)), end).toBeGreaterThanOrEqual(4.5);
            }
        }
    });
});
