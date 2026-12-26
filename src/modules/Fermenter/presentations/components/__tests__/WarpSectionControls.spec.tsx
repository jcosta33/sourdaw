import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { FERMENTER_PARAMS } from '../../../models/FermenterParams';
import { AUDIO_MOD_TARGET_NAMES, WARP_MODE_NAMES } from '../../../models/FermenterPatch';
import { WarpSection } from '../WarpSection';

// The suite's tooltip stub prints every reason at rest; these cases are about when it shows.
vi.unmock('#/components/ui/tooltip');

const WARP_OFF = 'No effect while Warp is off.';
const NO_TARGET = 'No effect while no target is chosen.';
const NO_DEPTH = 'No effect while Depth is 0%.';
const NO_RATE = 'No effect while Rate is 0 Hz.';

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
/** A knob with a reason is dimmed and described by it; a live one has neither. */
function expectReason(name: string, reason: string | null): void {
    if (reason === null) {
        expect(dial(name)).not.toHaveClass('opacity-45');
        expect(knob(name)).not.toHaveAccessibleDescription();
        return;
    }
    expect(dial(name)).toHaveClass('opacity-45');
    expect(knob(name)).toHaveAccessibleDescription(reason);
}
const warpKeys = () => within(screen.getByRole('group', { name: 'Warp mode' }));
const targetKeys = () => within(screen.getByRole('group', { name: 'Audio-rate target' }));

describe('Warp and audio-rate modulation controls', () => {
    it('offers every warp mode and routes each to warpMode', () => {
        const { onParam } = renderSection({ warpMode: 5 });

        expect(warpKeys().getAllByRole('button')).toHaveLength(WARP_MODE_NAMES.length);
        for (const [index, name] of WARP_MODE_NAMES.entries()) {
            fireEvent.click(warpKeys().getByRole('button', { name }));
            expect(onParam).toHaveBeenLastCalledWith('warpMode', index);
        }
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
        for (const [index, name] of AUDIO_MOD_TARGET_NAMES.entries()) {
            fireEvent.click(targetKeys().getByRole('button', { name }));
            expect(onParam).toHaveBeenLastCalledWith('audioModTarget', index);
        }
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

    // With a target chosen, the engine modulates only above a depth of 0.001, and at a rate of 0 a new note's
    // modulator never leaves zero. So each knob does nothing while the other one is at or under that.
    it.each([
        { rate: 0, depth: 0, rateReason: NO_DEPTH, depthReason: NO_RATE },
        { rate: 0, depth: 0.18, rateReason: null, depthReason: NO_RATE },
        { rate: 1100, depth: 0, rateReason: NO_DEPTH, depthReason: null },
        { rate: 1100, depth: 0.18, rateReason: null, depthReason: null },
        { rate: 1100, depth: 0.001, rateReason: NO_DEPTH, depthReason: null },
        { rate: 1100, depth: 0.0011, rateReason: null, depthReason: null },
        { rate: 0.1, depth: 0.18, rateReason: null, depthReason: null },
    ])(
        'dims rate and depth by each other at a rate of $rate and a depth of $depth',
        ({ rate, depth, rateReason, depthReason }) => {
            renderSection({ audioModTarget: 2, audioModRate: rate, audioModDepth: depth });

            // A live knob has an empty description and no dimming.
            const rateKnob = 'Audio-rate modulation rate';
            const depthKnob = 'Audio-rate modulation depth';
            expect(dial(rateKnob)?.classList.contains('opacity-45')).toBe(rateReason !== null);
            expect(knob(rateKnob)).toHaveAccessibleDescription(rateReason ?? '');
            expect(dial(depthKnob)?.classList.contains('opacity-45')).toBe(depthReason !== null);
            expect(knob(depthKnob)).toHaveAccessibleDescription(depthReason ?? '');
        }
    );

    it.each([
        [0, 0],
        [0, 0.18],
        [1100, 0],
        [1100, 0.18],
    ])('names the missing target first, at a rate of %s and a depth of %s', (rate, depth) => {
        renderSection({ audioModTarget: 0, audioModRate: rate, audioModDepth: depth });

        for (const name of ['Audio-rate modulation rate', 'Audio-rate modulation depth']) {
            expect(dial(name)).toHaveClass('opacity-45');
            expect(knob(name)).toHaveAccessibleDescription(NO_TARGET);
        }
    });

    it('brightens a knob as soon as the other one is turned up, and still sets both while dimmed', () => {
        const { rerender, onParam } = renderSection({ audioModTarget: 1, audioModRate: 0, audioModDepth: 0 });

        fireEvent.keyDown(knob('Audio-rate modulation rate'), { key: 'ArrowUp' });
        expect(onParam).toHaveBeenLastCalledWith('audioModRate', 1);
        fireEvent.keyDown(knob('Audio-rate modulation depth'), { key: 'ArrowUp' });
        expect(onParam).toHaveBeenLastCalledWith('audioModDepth', 0.01);

        rerender(section({ audioModTarget: 1, audioModRate: 1, audioModDepth: 0 }, onParam));
        expectReason('Audio-rate modulation depth', null);
        expectReason('Audio-rate modulation rate', NO_DEPTH);

        rerender(section({ audioModTarget: 1, audioModRate: 1, audioModDepth: 0.01 }, onParam));
        expectReason('Audio-rate modulation rate', null);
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

    // Neither the rate nor the amount has a declared step, so each knob's step is stated here.
    it.each([
        ['Warp amount', 'warpAmount', 0.42, 0.43],
        ['Audio-rate modulation rate', 'audioModRate', 1100, 1101],
        ['Audio-rate modulation depth', 'audioModDepth', 0.18, 0.19],
    ] as const)('gives %s the range and default of its parameter', (name, key, value, stepped) => {
        const definition = FERMENTER_PARAMS.find((param) => param.id === key);
        const { onParam } = renderSection({ warpMode: 1, audioModTarget: 1, [key]: value });
        const slider = knob(name);

        expect(slider).toHaveAttribute('aria-valuemin', String(definition?.min));
        expect(slider).toHaveAttribute('aria-valuemax', String(definition?.max));
        fireEvent.keyDown(slider, { key: 'ArrowUp' });
        expect(onParam).toHaveBeenLastCalledWith(key, stepped);
        fireEvent.doubleClick(slider);
        expect(onParam).toHaveBeenLastCalledWith(key, definition?.default);
    });

    it.each([1, 2, 3, 4, 5, 6])('leaves Amount bright for warp mode %s', (warpMode) => {
        renderSection({ warpMode });

        expect(dial('Warp amount')).not.toHaveClass('opacity-45');
        expect(knob('Warp amount')).not.toHaveAccessibleDescription();
    });

    it.each([0, 1, 2, 3, 4, 5, 6])('chooses exactly one warp mode key for a stored mode of %s', (warpMode) => {
        renderSection({ warpMode });

        expect(warpKeys().getAllByRole('button', { pressed: true })).toEqual([
            warpKeys().getByRole('button', { name: WARP_MODE_NAMES[warpMode] }),
        ]);
    });

    it.each([0, 1, 2, 3])('chooses exactly one target key for a stored target of %s', (audioModTarget) => {
        renderSection({ audioModTarget });

        expect(targetKeys().getAllByRole('button', { pressed: true })).toEqual([
            targetKeys().getByRole('button', { name: AUDIO_MOD_TARGET_NAMES[audioModTarget] }),
        ]);
    });

    // 0.29 times 100 is just under 29.
    it('rounds a percentage to the nearest one, printed and spoken', () => {
        renderSection({ warpMode: 1, audioModTarget: 1, warpAmount: 0.29, audioModDepth: 0.29 });

        expect(screen.getAllByText('29%')).toHaveLength(2);
        expect(knob('Warp amount')).toHaveAttribute('aria-valuetext', '29%');
        expect(knob('Audio-rate modulation depth')).toHaveAttribute('aria-valuetext', '29%');
    });

    it('prints amount and depth as percentages under their names', () => {
        renderSection();

        expect(screen.getByText('Amount')).toBeInTheDocument();
        expect(screen.getByText('42%')).toBeInTheDocument();
        expect(screen.getByText('Depth')).toBeInTheDocument();
        expect(screen.getByText('18%')).toBeInTheDocument();
    });
});
