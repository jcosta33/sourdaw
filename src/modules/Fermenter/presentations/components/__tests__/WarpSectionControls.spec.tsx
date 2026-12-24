import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { AUDIO_MOD_TARGET_NAMES, WARP_MODE_NAMES } from '../../../models/FermenterPatch';
import { WarpSection } from '../WarpSection';

// The suite's tooltip stub prints every reason at rest; these cases are about when it shows.
vi.unmock('#/components/ui/tooltip');

const WARP_OFF = 'No effect while Warp is off.';
const NO_TARGET = 'No effect while no target is chosen.';

function renderSection(overrides: Partial<Parameters<typeof WarpSection>[0]> = {}) {
    const onParam = vi.fn<(key: string, value: number) => void>();
    const view = render(
        <WarpSection
            warpMode={0}
            warpAmount={0.42}
            audioModRate={1100}
            audioModDepth={0.18}
            audioModTarget={0}
            onParam={onParam}
            {...overrides}
        />
    );
    return { ...view, onParam };
}

const knob = (name: string) => screen.getByRole('slider', { name });
const warpKeys = () => within(screen.getByRole('group', { name: 'Warp mode' }));
const targetKeys = () => within(screen.getByRole('group', { name: 'Audio-rate target' }));

describe('Warp and audio-rate modulation controls', () => {
    it('offers every warp mode and routes each to warpMode', () => {
        const { onParam } = renderSection({ warpMode: 5 });

        expect(warpKeys().getAllByRole('button')).toHaveLength(WARP_MODE_NAMES.length);
        WARP_MODE_NAMES.forEach((name, index) => {
            fireEvent.click(warpKeys().getByRole('button', { name }));
            expect(onParam).toHaveBeenLastCalledWith('warpMode', index);
        });
        expect(warpKeys().getByRole('button', { name: 'Formant' })).toHaveAttribute('aria-pressed', 'true');
        expect(warpKeys().getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'false');
    });

    it('prints short target names, keeps the full accessible names, and routes each to audioModTarget', () => {
        const { onParam } = renderSection({ audioModTarget: 2 });

        expect(
            targetKeys()
                .getAllByRole('button')
                .map((key) => key.textContent)
        ).toEqual(['Off', 'Pitch', 'Amp', 'Filter']);
        AUDIO_MOD_TARGET_NAMES.forEach((name, index) => {
            fireEvent.click(targetKeys().getByRole('button', { name }));
            expect(onParam).toHaveBeenLastCalledWith('audioModTarget', index);
        });
        expect(targetKeys().getByRole('button', { name: 'Amp (AM)' })).toHaveAttribute('aria-pressed', 'true');
    });

    it.each([
        ['Warp amount', 'warpAmount', '0.43', WARP_OFF],
        ['Audio-rate modulation rate', 'audioModRate', '1101', NO_TARGET],
        ['Audio-rate modulation depth', 'audioModDepth', '0.19', NO_TARGET],
    ])('shows %s while it has no effect, with the reason, and still sets it', async (name, key, next, reason) => {
        const { onParam } = renderSection();

        expect(knob(name)).not.toHaveAttribute('aria-disabled');
        expect(knob(name)).toHaveAccessibleDescription(reason);

        act(() => knob(name).focus());
        expect(await screen.findByRole('tooltip')).toHaveTextContent(reason);

        fireEvent.keyDown(knob(name), { key: 'ArrowUp' });
        expect(onParam).toHaveBeenLastCalledWith(key, Number(next));
    });

    it('gives no reason once a warp mode and a target are chosen', () => {
        renderSection({ warpMode: 1, audioModTarget: 3 });

        for (const name of ['Warp amount', 'Audio-rate modulation rate', 'Audio-rate modulation depth']) {
            expect(knob(name)).not.toHaveAccessibleDescription();
            act(() => knob(name).focus());
            expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
        }
    });

    it('keeps a focused knob in place when its reason goes away', () => {
        const { rerender, onParam } = renderSection();
        const amount = knob('Warp amount');
        act(() => amount.focus());

        rerender(
            <WarpSection
                warpMode={1}
                warpAmount={0.42}
                audioModRate={1100}
                audioModDepth={0.18}
                audioModTarget={0}
                onParam={onParam}
            />
        );

        expect(knob('Warp amount')).toBe(amount);
        expect(amount).toHaveFocus();
    });

    it.each([
        [8, '8.0 Hz'],
        [220, '220 Hz'],
        [1100, '1.1 kHz'],
    ])('prints and says a rate of %s as %s', (rate, text) => {
        renderSection({ audioModTarget: 1, audioModRate: rate });

        expect(screen.getByText(text)).toBeInTheDocument();
        expect(knob('Audio-rate modulation rate')).toHaveAttribute('aria-valuetext', text);
    });

    it('prints amount and depth as percentages under their names', () => {
        renderSection();

        expect(screen.getByText('Amount')).toBeInTheDocument();
        expect(screen.getByText('42%')).toBeInTheDocument();
        expect(screen.getByText('Depth')).toBeInTheDocument();
        expect(screen.getByText('18%')).toBeInTheDocument();
    });
});
