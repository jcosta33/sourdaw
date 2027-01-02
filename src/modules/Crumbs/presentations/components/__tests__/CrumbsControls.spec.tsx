import { useState } from 'react';

import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { type CrumbsPersistedParamId } from '../../../models/CrumbsParameterMap';
import { type EnvelopeParams, type VoiceStackParams } from '../../../models/CrumbsTypes';
import { CrumbsControls } from '../CrumbsControls';

type Props = React.ComponentProps<typeof CrumbsControls>;

const ENVELOPE: EnvelopeParams = { attack: 0.01, hold: 0, decay: 0.3, sustain: 1, release: 0.1 };
const STACKED: VoiceStackParams = { stackCount: 3, detuneSpread: 12, stackSpread: 0.4 };
const SINGLE: VoiceStackParams = { stackCount: 1, detuneSpread: 0, stackSpread: 0 };
const STACK_REASON = 'Detune and Spread need at least two voices.';
const RELEASE_REASON = 'Release has no effect on slices.';

function defaultProps(overrides: Partial<Props> = {}): Props {
    return {
        mode: 'quick',
        envelope: ENVELOPE,
        filterCutoff: 8000,
        filterResonance: 1,
        masterGain: 1,
        tune: 0,
        pan: 0,
        voiceStack: STACKED,
        onParamChange: vi.fn(),
        onStackChange: vi.fn(),
        ...overrides,
    };
}

function knob(name: string): HTMLElement {
    return screen.getByRole('slider', { name });
}

type ParameterInteraction = {
    label: string;
    paramId: CrumbsPersistedParamId;
    value: number;
    nextValue: number;
    overrides: Partial<Props>;
};

const PARAMETER_INTERACTIONS = [
    { label: 'Attack', paramId: 'attack', value: 0.01, nextValue: 0.011, overrides: {} },
    {
        label: 'Hold',
        paramId: 'hold',
        value: 0.2,
        nextValue: 0.201,
        overrides: { envelope: { ...ENVELOPE, hold: 0.2 } },
    },
    { label: 'Decay', paramId: 'decay', value: 0.3, nextValue: 0.301, overrides: {} },
    {
        label: 'Sustain',
        paramId: 'sustain',
        value: 0.5,
        nextValue: 0.51,
        overrides: { envelope: { ...ENVELOPE, sustain: 0.5 } },
    },
    {
        label: 'Release',
        paramId: 'release',
        value: 0.2,
        nextValue: 0.201,
        overrides: { envelope: { ...ENVELOPE, release: 0.2 } },
    },
    { label: 'Cutoff', paramId: 'filterCutoff', value: 8000, nextValue: 8010, overrides: { filterCutoff: 8000 } },
    {
        label: 'Resonance',
        paramId: 'filterResonance',
        value: 5,
        nextValue: 5.1,
        overrides: { filterResonance: 5 },
    },
    { label: 'Gain', paramId: 'masterGain', value: 1, nextValue: 1.01, overrides: { masterGain: 1 } },
    { label: 'Tune', paramId: 'tune', value: 1, nextValue: 1.1, overrides: { tune: 1 } },
    { label: 'Pan', paramId: 'pan', value: 0.2, nextValue: 0.21, overrides: { pan: 0.2 } },
] as const satisfies ReadonlyArray<ParameterInteraction>;

const STACK_INTERACTIONS = [
    { label: 'Voices', value: 3, update: { stackCount: 4 } },
    { label: 'Detune', value: 12, update: { detuneSpread: 12.5 } },
    { label: 'Spread', value: 0.4, update: { stackSpread: 0.41 } },
] as const;

const VALUE_TEXTS = [
    { name: 'Tune', text: '−2.0 st', overrides: { tune: -2 } },
    { name: 'Tune', text: '0.0 st', overrides: { tune: 0 } },
    { name: 'Tune', text: '+2.0 st', overrides: { tune: 2 } },
    { name: 'Voices', text: '3', overrides: {} },
    { name: 'Detune', text: '12.0 ct', overrides: {} },
    { name: 'Spread', text: '40%', overrides: {} },
    { name: 'Attack', text: '1 ms', overrides: { envelope: { ...ENVELOPE, attack: 0.001 } } },
    { name: 'Hold', text: '30 ms', overrides: { envelope: { ...ENVELOPE, hold: 0.03 } } },
    { name: 'Hold', text: '0 ms', overrides: {} },
    { name: 'Decay', text: '0.15 s', overrides: { envelope: { ...ENVELOPE, decay: 0.15 } } },
    { name: 'Sustain', text: '25%', overrides: { envelope: { ...ENVELOPE, sustain: 0.25 } } },
    { name: 'Release', text: '0.10 s', overrides: {} },
    { name: 'Cutoff', text: '9.4 kHz', overrides: { filterCutoff: 9400 } },
    { name: 'Cutoff', text: '9410 Hz', overrides: { filterCutoff: 9410 } },
    { name: 'Cutoff', text: '850 Hz', overrides: { filterCutoff: 850 } },
    { name: 'Resonance', text: '1.4', overrides: { filterResonance: 1.4 } },
    { name: 'Gain', text: '80%', overrides: { masterGain: 0.8 } },
    { name: 'Pan', text: 'C', overrides: { pan: 0 } },
    { name: 'Pan', text: 'L12', overrides: { pan: -0.12 } },
    { name: 'Pan', text: 'R12', overrides: { pan: 0.12 } },
] as const;

type FineStep = {
    name: string;
    from: number;
    key: 'ArrowUp' | 'ArrowDown';
    at: (value: number) => Partial<Props>;
    before: string;
    after: string;
};

const envelopeAt =
    (id: keyof EnvelopeParams) =>
    (value: number): Partial<Props> => ({ envelope: { ...ENVELOPE, [id]: value } });
const stackAt =
    (id: keyof VoiceStackParams) =>
    (value: number): Partial<Props> => ({ voiceStack: { ...STACKED, [id]: value } });
const tuneAt = (tune: number): Partial<Props> => ({ tune });
const panAt = (pan: number): Partial<Props> => ({ pan });

/** One Shift+arrow press, a tenth of a knob's step, with what the knob displays and speaks before and after it. */
const FINE_STEPS: ReadonlyArray<FineStep> = [
    { name: 'Tune', from: 0, key: 'ArrowUp', at: tuneAt, before: '0.0 st', after: '+0.01 st' },
    { name: 'Tune', from: 0, key: 'ArrowDown', at: tuneAt, before: '0.0 st', after: '−0.01 st' },
    {
        name: 'Detune',
        from: 3,
        key: 'ArrowUp',
        at: stackAt('detuneSpread'),
        before: '3.0 ct',
        after: '3.05 ct',
    },
    {
        name: 'Spread',
        from: 0.4,
        key: 'ArrowUp',
        at: stackAt('stackSpread'),
        before: '40%',
        after: '40.1%',
    },
    {
        name: 'Attack',
        from: 0.03,
        key: 'ArrowUp',
        at: envelopeAt('attack'),
        before: '30 ms',
        after: '30.1 ms',
    },
    {
        name: 'Attack',
        from: 0.5,
        key: 'ArrowUp',
        at: envelopeAt('attack'),
        before: '0.50 s',
        after: '0.5001 s',
    },
    { name: 'Hold', from: 0, key: 'ArrowUp', at: envelopeAt('hold'), before: '0 ms', after: '0.1 ms' },
    {
        name: 'Decay',
        from: 0.3,
        key: 'ArrowUp',
        at: envelopeAt('decay'),
        before: '0.30 s',
        after: '0.3001 s',
    },
    {
        name: 'Sustain',
        from: 1,
        key: 'ArrowDown',
        at: envelopeAt('sustain'),
        before: '100%',
        after: '99.9%',
    },
    {
        name: 'Release',
        from: 0.03,
        key: 'ArrowDown',
        at: envelopeAt('release'),
        before: '30 ms',
        after: '29.9 ms',
    },
    {
        name: 'Release',
        from: 2,
        key: 'ArrowUp',
        at: envelopeAt('release'),
        before: '2.00 s',
        after: '2.0001 s',
    },
    {
        name: 'Cutoff',
        from: 8000,
        key: 'ArrowUp',
        at: (filterCutoff) => ({ filterCutoff }),
        before: '8.0 kHz',
        after: '8001 Hz',
    },
    {
        name: 'Resonance',
        from: 1,
        key: 'ArrowUp',
        at: (filterResonance) => ({ filterResonance }),
        before: '1.0',
        after: '1.01',
    },
    {
        name: 'Gain',
        from: 0.8,
        key: 'ArrowUp',
        at: (masterGain) => ({ masterGain }),
        before: '80%',
        after: '80.1%',
    },
    { name: 'Pan', from: 0, key: 'ArrowUp', at: panAt, before: 'C', after: 'R0.1' },
    { name: 'Pan', from: 0, key: 'ArrowDown', at: panAt, before: 'C', after: 'L0.1' },
];

/** Half of the knob's 150px sweep, up from the bottom of each range. */
const HALF_SWEEP_DRAGS = [
    { name: 'Attack', paramId: 'attack', halfway: 0.045 },
    { name: 'Decay', paramId: 'decay', halfway: 0.071 },
    { name: 'Release', paramId: 'release', halfway: 0.1 },
    { name: 'Cutoff', paramId: 'filterCutoff', halfway: 630 },
    // Hold is linear: the same travel reaches the middle of its range.
    { name: 'Hold', paramId: 'hold', halfway: 1 },
] as const;

describe('CrumbsControls — strip', () => {
    it.each([
        { group: 'Pitch and stack', knobs: ['Tune', 'Voices', 'Detune', 'Spread'] },
        { group: 'Envelope', knobs: ['Attack', 'Hold', 'Decay', 'Sustain', 'Release'] },
        { group: 'Filter', knobs: ['Cutoff', 'Resonance'] },
        { group: 'Output', knobs: ['Gain', 'Pan'] },
    ])('names the $group group and its knobs in order', ({ group, knobs }) => {
        render(<CrumbsControls {...defaultProps()} />);

        const region = screen.getByRole('region', { name: group });
        expect(within(region).getByRole('heading', { name: group })).toBeVisible();
        const names = within(region)
            .getAllByRole('slider')
            .map((slider) => slider.getAttribute('aria-label'));
        expect(names).toEqual(knobs);
    });

    it.each(VALUE_TEXTS)('prints and speaks $name identically as $text', ({ name, text, overrides }) => {
        render(<CrumbsControls {...defaultProps(overrides)} />);

        expect(knob(name)).toHaveAttribute('aria-valuetext', text);
        expect(knob(name).parentElement).toHaveTextContent(`${name}${text}`);
    });

    it.each(FINE_STEPS)(
        'prints and speaks $name as $after after Shift+$key from $before',
        ({ name, from, key, at, before, after }) => {
            let edited = from;
            const onParamChange: Props['onParamChange'] = (_paramId, value) => {
                edited = value;
            };
            const onStackChange: Props['onStackChange'] = (updates) => {
                [edited = from] = Object.values(updates);
            };
            const { rerender } = render(
                <CrumbsControls {...defaultProps({ ...at(from), onParamChange, onStackChange })} />
            );
            expect(knob(name)).toHaveAttribute('aria-valuetext', before);
            expect(knob(name).parentElement?.lastElementChild?.textContent).toBe(before);

            const control = knob(name);
            fireEvent.keyDown(control, { key, shiftKey: true });
            fireEvent.keyUp(control, { key, shiftKey: true });
            rerender(<CrumbsControls {...defaultProps(at(edited))} />);

            expect(knob(name)).toHaveAttribute('aria-valuetext', after);
            expect(knob(name).parentElement?.lastElementChild?.textContent).toBe(after);
        }
    );

    it('steps Voices by whole counts on Shift+ArrowUp and Shift+drag without emitting fractions', () => {
        const onStackChange = vi.fn();
        function ControlledVoices(): React.JSX.Element {
            const [voiceStack, setVoiceStack] = useState(STACKED);
            return (
                <CrumbsControls
                    {...defaultProps({
                        voiceStack,
                        onStackChange: (updates, isTransient) => {
                            onStackChange(updates, isTransient);
                            setVoiceStack((prev) => ({ ...prev, ...updates }));
                        },
                    })}
                />
            );
        }
        render(<ControlledVoices />);

        const voices = knob('Voices');
        Object.assign(voices, { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn() });

        fireEvent.keyDown(voices, { key: 'ArrowUp', shiftKey: true });
        fireEvent.keyUp(voices, { key: 'ArrowUp', shiftKey: true });

        expect(voices).toHaveAttribute('aria-valuenow', '4');
        expect(voices).toHaveAttribute('aria-valuetext', '4');
        expect(voices.parentElement?.lastElementChild?.textContent).toBe('4');

        fireEvent.pointerDown(voices, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(voices, { pointerId: 1, clientY: -20, shiftKey: true });
        fireEvent.pointerUp(voices, { pointerId: 1 });

        expect(voices).toHaveAttribute('aria-valuenow', '5');
        expect(voices).toHaveAttribute('aria-valuetext', '5');
        expect(voices.parentElement?.lastElementChild?.textContent).toBe('5');
        expect(onStackChange.mock.calls).toEqual([
            [{ stackCount: 4 }, true],
            [{ stackCount: 4 }, false],
            [{ stackCount: 5 }, true],
            [{ stackCount: 5 }, false],
        ]);
    });
});

describe('CrumbsControls — knobs with no effect', () => {
    it.each(['Detune', 'Spread'])('fades %s with its reason while there is one voice, and still sets it', (name) => {
        const onStackChange = vi.fn();
        render(<CrumbsControls {...defaultProps({ voiceStack: SINGLE, onStackChange })} />);

        expect(knob(name)).toHaveAccessibleDescription(STACK_REASON);
        expect(knob(name).querySelector('.opacity-45')).not.toBeNull();
        expect(knob(name)).not.toHaveAttribute('aria-disabled');
        const control = knob(name);
        fireEvent.keyDown(control, { key: 'ArrowUp' });
        fireEvent.keyUp(control, { key: 'ArrowUp' });
        expect(onStackChange).toHaveBeenCalledTimes(2);
        expect(onStackChange).toHaveBeenLastCalledWith(expect.any(Object), false);
    });

    it.each(['Detune', 'Spread'])('draws %s at full strength with two voices', (name) => {
        render(<CrumbsControls {...defaultProps({ voiceStack: { ...STACKED, stackCount: 2 } })} />);

        expect(knob(name)).not.toHaveAttribute('title');
        expect(knob(name).querySelector('.opacity-45')).toBeNull();
    });

    it('fades Release with its reason in Slice mode, and still sets it', () => {
        const onParamChange = vi.fn();
        render(<CrumbsControls {...defaultProps({ mode: 'slice', onParamChange })} />);

        expect(knob('Release')).toHaveAccessibleDescription(RELEASE_REASON);
        expect(knob('Release').querySelector('.opacity-45')).not.toBeNull();
        expect(knob('Release')).not.toHaveAttribute('aria-disabled');
        const release = knob('Release');
        fireEvent.keyDown(release, { key: 'ArrowUp' });
        fireEvent.keyUp(release, { key: 'ArrowUp' });
        expect(onParamChange.mock.calls).toEqual([
            ['release', 0.101, true],
            ['release', 0.101, false],
        ]);
    });

    it.each(['quick', 'drum', 'warp', 'record'] as const)('draws Release at full strength in %s mode', (mode) => {
        render(<CrumbsControls {...defaultProps({ mode })} />);

        expect(knob('Release')).not.toHaveAttribute('title');
        expect(knob('Release').querySelector('.opacity-45')).toBeNull();
    });
});

describe('CrumbsControls — knob interactions', () => {
    it.each(PARAMETER_INTERACTIONS)(
        'reports the $label ArrowUp edit with the committed value',
        ({ label, paramId, value, nextValue, overrides }) => {
            const onParamChange = vi.fn();
            render(<CrumbsControls {...defaultProps({ ...overrides, onParamChange })} />);

            const control = knob(label);
            expect(control).toHaveAttribute('aria-valuenow', String(value));
            fireEvent.keyDown(control, { key: 'ArrowUp' });
            fireEvent.keyUp(control, { key: 'ArrowUp' });

            expect(onParamChange.mock.calls).toEqual([
                [paramId, nextValue, true],
                [paramId, nextValue, false],
            ]);
        }
    );

    it.each(STACK_INTERACTIONS)(
        'reports the $label ArrowUp edit as a committed stack update',
        ({ label, value, update }) => {
            const onStackChange = vi.fn();
            render(<CrumbsControls {...defaultProps({ onStackChange })} />);

            const control = knob(label);
            expect(control).toHaveAttribute('aria-valuenow', String(value));
            fireEvent.keyDown(control, { key: 'ArrowUp' });
            fireEvent.keyUp(control, { key: 'ArrowUp' });

            expect(onStackChange.mock.calls).toEqual([
                [update, true],
                [update, false],
            ]);
        }
    );

    it.each(HALF_SWEEP_DRAGS)(
        'previews $halfway for $name half way up its travel, then commits it',
        ({ name, paramId, halfway }) => {
            const onParamChange = vi.fn();
            const envelope = { ...ENVELOPE, attack: 0.001, hold: 0, decay: 0.001, release: 0.001 };
            render(<CrumbsControls {...defaultProps({ envelope, filterCutoff: 20, onParamChange })} />);
            Object.assign(knob(name), { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn() });

            fireEvent.pointerDown(knob(name), { button: 0, pointerId: 1, clientY: 100 });
            fireEvent.pointerMove(knob(name), { pointerId: 1, clientY: 25 });
            fireEvent.pointerUp(knob(name), { pointerId: 1 });

            expect(onParamChange.mock.calls).toEqual([
                [paramId, halfway, true],
                [paramId, halfway, false],
            ]);
        }
    );
});
