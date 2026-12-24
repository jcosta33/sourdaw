import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { AUDIO_MOD_TARGET_NAMES, WARP_MODE_NAMES } from '../../../models/FermenterPatch';
import { WarpSection } from '../WarpSection';

// The suite's tooltip stub prints every reason at rest; these cases are about when it shows.
vi.unmock('#/components/ui/tooltip');

const WARP_OFF = 'No effect while Warp is off.';
const NO_TARGET = 'No effect while no target is chosen.';

const INERT_KNOBS = [
    ['Warp amount', 'warpAmount', 0.43, WARP_OFF],
    ['Audio-rate modulation rate', 'audioModRate', 1101, NO_TARGET],
    ['Audio-rate modulation depth', 'audioModDepth', 0.19, NO_TARGET],
] as const;

type SectionProps = Parameters<typeof WarpSection>[0];
type OnParam = SectionProps['onParam'];

function section(overrides: Partial<SectionProps>, onParam: OnParam) {
    return (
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
}

function renderSection(overrides: Partial<SectionProps> = {}) {
    const onParam = vi.fn<OnParam>();
    const view = render(section(overrides, onParam), { wrapper: TooltipProvider });
    return { ...view, onParam };
}

const knob = (name: string) => screen.getByRole('slider', { name });
/** The dial, which is all of a dimmed knob that fades. */
const dial = (name: string) => knob(name).querySelector('.rounded-full');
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

    it.each(INERT_KNOBS)('dims %s while it has no effect and still sets it', (name, key, next) => {
        const { onParam } = renderSection();

        expect(dial(name)).toHaveClass('opacity-45');
        expect(knob(name)).not.toHaveAttribute('aria-disabled');

        fireEvent.keyDown(knob(name), { key: 'ArrowUp' });
        expect(onParam).toHaveBeenLastCalledWith(key, next);

        onParam.mockClear();
        fireEvent.pointerDown(knob(name), { button: 0, pointerId: 1, clientY: 200 });
        fireEvent.pointerMove(knob(name), { pointerId: 1, clientY: 170 });
        fireEvent.pointerUp(knob(name), { pointerId: 1, clientY: 170 });
        expect(onParam).toHaveBeenCalledWith(key, expect.any(Number));

        onParam.mockClear();
        fireEvent.doubleClick(knob(name));
        expect(onParam).toHaveBeenLastCalledWith(key, 0);
    });

    it.each(INERT_KNOBS)(
        'gives the reason for %s on focus and describes it exactly once',
        async (name, _key, _next, reason) => {
            renderSection();
            const slider = knob(name);

            act(() => slider.focus());

            expect(await screen.findByRole('tooltip')).toHaveTextContent(reason);
            expect(slider).toHaveAccessibleDescription(reason);
            expect(slider).not.toHaveAttribute('title');
            expect(slider.parentElement?.closest('[aria-describedby]')).toBeNull();
        }
    );

    it('drops the dimming and the reasons once a warp mode and a target are chosen', () => {
        const { rerender, onParam } = renderSection();
        for (const [name] of INERT_KNOBS) {
            expect(dial(name)).toHaveClass('opacity-45');
        }

        rerender(section({ warpMode: 1, audioModTarget: 3 }, onParam));

        for (const [name] of INERT_KNOBS) {
            expect(dial(name)).not.toHaveClass('opacity-45');
            expect(knob(name)).not.toHaveAccessibleDescription();
            act(() => knob(name).focus());
            expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
        }
    });

    it.each(INERT_KNOBS)('keeps the focus on %s when its reason goes and comes back', (name) => {
        const { rerender, onParam } = renderSection();
        const slider = knob(name);
        act(() => slider.focus());
        expect(dial(name)).toHaveClass('opacity-45');

        rerender(section({ warpMode: 1, audioModTarget: 1 }, onParam));
        expect(dial(name)).not.toHaveClass('opacity-45');
        expect(knob(name)).toBe(slider);
        expect(slider).toHaveFocus();

        rerender(section({}, onParam));
        expect(dial(name)).toHaveClass('opacity-45');
        expect(knob(name)).toBe(slider);
        expect(slider).toHaveFocus();
    });

    it.each([
        [8, '8.0 Hz'],
        [220, '220 Hz'],
    ])('prints and says a rate of %s as %s', (rate, text) => {
        renderSection({ audioModTarget: 1, audioModRate: rate });

        expect(screen.getByText(text)).toBeInTheDocument();
        expect(knob('Audio-rate modulation rate')).toHaveAttribute('aria-valuetext', text);
    });

    it.each([
        [1100, '1.1 kHz', '1100 Hz'],
        [1101, '1.1 kHz', '1101 Hz'],
        [220.1, '220 Hz', '220.1 Hz'],
    ])('prints a rate of %s as %s and says %s', (rate, printed, spoken) => {
        renderSection({ audioModTarget: 1, audioModRate: rate });

        expect(screen.getByText(printed)).toBeInTheDocument();
        expect(knob('Audio-rate modulation rate')).toHaveAttribute('aria-valuetext', spoken);
    });

    it('says a fine step of amount and depth that the printed percentage rounds away', () => {
        renderSection({ warpMode: 1, audioModTarget: 1, warpAmount: 0.421, audioModDepth: 0.181 });

        expect(screen.getByText('42%')).toBeInTheDocument();
        expect(knob('Warp amount')).toHaveAttribute('aria-valuetext', '42.1%');
        expect(screen.getByText('18%')).toBeInTheDocument();
        expect(knob('Audio-rate modulation depth')).toHaveAttribute('aria-valuetext', '18.1%');
    });

    it('prints amount and depth as percentages under their names', () => {
        renderSection();

        expect(screen.getByText('Amount')).toBeInTheDocument();
        expect(screen.getByText('42%')).toBeInTheDocument();
        expect(screen.getByText('Depth')).toBeInTheDocument();
        expect(screen.getByText('18%')).toBeInTheDocument();
    });
});
