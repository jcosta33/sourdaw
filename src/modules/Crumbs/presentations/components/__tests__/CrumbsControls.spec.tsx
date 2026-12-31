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
const RELEASE_REASON = 'Slices play to the end, so Release has no effect here.';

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
    { name: 'Tune', text: '−2.0 st', spoken: '−2.0 st', overrides: { tune: -2 } },
    { name: 'Tune', text: '0.0 st', spoken: '0.0 st', overrides: { tune: 0 } },
    { name: 'Tune', text: '+2.0 st', spoken: '+2.0 st', overrides: { tune: 2 } },
    { name: 'Voices', text: '3', spoken: '3', overrides: {} },
    { name: 'Detune', text: '12.0 ct', spoken: '12.0 ct', overrides: {} },
    { name: 'Spread', text: '40%', spoken: '40%', overrides: {} },
    { name: 'Attack', text: '1 ms', spoken: '1 ms', overrides: { envelope: { ...ENVELOPE, attack: 0.001 } } },
    { name: 'Hold', text: '30 ms', spoken: '30 ms', overrides: { envelope: { ...ENVELOPE, hold: 0.03 } } },
    { name: 'Hold', text: '0 ms', spoken: '0 ms', overrides: {} },
    { name: 'Decay', text: '0.15 s', spoken: '0.150 s', overrides: { envelope: { ...ENVELOPE, decay: 0.15 } } },
    { name: 'Sustain', text: '25%', spoken: '25%', overrides: { envelope: { ...ENVELOPE, sustain: 0.25 } } },
    { name: 'Release', text: '0.10 s', spoken: '0.100 s', overrides: {} },
    { name: 'Cutoff', text: '9.4 kHz', spoken: '9400 Hz', overrides: { filterCutoff: 9400 } },
    { name: 'Cutoff', text: '9.4 kHz', spoken: '9410 Hz', overrides: { filterCutoff: 9410 } },
    { name: 'Cutoff', text: '850 Hz', spoken: '850 Hz', overrides: { filterCutoff: 850 } },
    { name: 'Resonance', text: '1.4', spoken: '1.4', overrides: { filterResonance: 1.4 } },
    { name: 'Gain', text: '80%', spoken: '80%', overrides: { masterGain: 0.8 } },
    { name: 'Pan', text: 'C', spoken: 'C', overrides: { pan: 0 } },
    { name: 'Pan', text: 'L12', spoken: 'L12', overrides: { pan: -0.12 } },
    { name: 'Pan', text: 'R12', spoken: 'R12', overrides: { pan: 0.12 } },
] as const;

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

    it.each(VALUE_TEXTS)('prints $name as $text and speaks it as $spoken', ({ name, text, spoken, overrides }) => {
        render(<CrumbsControls {...defaultProps(overrides)} />);

        expect(knob(name)).toHaveAttribute('aria-valuetext', spoken);
        expect(knob(name).parentElement).toHaveTextContent(`${name}${text}`);
    });
});

describe('CrumbsControls — knobs with no effect', () => {
    it.each(['Detune', 'Spread'])('fades %s with its reason while there is one voice, and still sets it', (name) => {
        const onStackChange = vi.fn();
        render(<CrumbsControls {...defaultProps({ voiceStack: SINGLE, onStackChange })} />);

        expect(knob(name)).toHaveAccessibleDescription(STACK_REASON);
        expect(knob(name).querySelector('.opacity-45')).not.toBeNull();
        expect(knob(name)).not.toHaveAttribute('aria-disabled');
        fireEvent.keyDown(knob(name), { key: 'ArrowUp' });
        expect(onStackChange).toHaveBeenCalledOnce();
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
        fireEvent.keyDown(knob('Release'), { key: 'ArrowUp' });
        expect(onParamChange).toHaveBeenCalledExactlyOnceWith('release', 0.101, false);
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

            expect(knob(label)).toHaveAttribute('aria-valuenow', String(value));
            fireEvent.keyDown(knob(label), { key: 'ArrowUp' });

            expect(onParamChange).toHaveBeenCalledExactlyOnceWith(paramId, nextValue, false);
        }
    );

    it.each(STACK_INTERACTIONS)(
        'reports the $label ArrowUp edit as a committed stack update',
        ({ label, value, update }) => {
            const onStackChange = vi.fn();
            render(<CrumbsControls {...defaultProps({ onStackChange })} />);

            expect(knob(label)).toHaveAttribute('aria-valuenow', String(value));
            fireEvent.keyDown(knob(label), { key: 'ArrowUp' });

            expect(onStackChange).toHaveBeenCalledExactlyOnceWith(update, false);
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
