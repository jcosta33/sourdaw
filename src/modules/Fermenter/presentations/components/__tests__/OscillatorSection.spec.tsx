import { type ReactElement } from 'react';

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { type RotaryKnobComponent } from '#/components/daw/RotaryKnob';

import { DEFAULT_PATCH } from '../../../models/FermenterPatch';
import { EngineRow } from '../EngineRow';
import { OscillatorSection } from '../OscillatorSection';
import { SourceRow } from '../SourceRow';

const NOT_SQUARE = "Only the Analog engine's square wave uses Width.";

// Test-only Knob: surfaces paramId and invokes onChange on click, so we can
// assert the section's param→callback routing without the real drag logic.
function TestKnob({
    paramId,
    value,
    step,
    dimmed,
    onChange,
    'aria-label': name,
    'aria-describedby': reasonId,
}: {
    paramId?: string;
    value: number;
    step?: number;
    dimmed?: boolean;
    onChange: (v: number) => void;
    'aria-label'?: string;
    'aria-describedby'?: string;
}): ReactElement {
    return (
        <button
            type="button"
            data-testid="knob"
            data-paramid={paramId}
            data-value={value}
            data-step={step}
            data-dimmed={dimmed === true}
            aria-label={name}
            aria-describedby={reasonId}
            onClick={() => onChange(0.9)}
        >
            knob
        </button>
    );
}

const knob = TestKnob as unknown as RotaryKnobComponent;

function defaultProps(overrides: Record<string, unknown> = {}) {
    return {
        rotaryKnob: knob,
        activeLayer: 0,
        numLayers: 1,
        engine: 0,
        waveform: 1,
        level: 0.8,
        coarse: 0,
        fine: 0,
        pulseWidth: 0.5,
        onEngineChange: vi.fn(),
        onWaveformChange: vi.fn(),
        onParam: vi.fn(),
        ...overrides,
    };
}

/** The Level, Coarse, Fine and Width knobs stand in the Source row. */
function sourceRow(overrides: Record<string, unknown> = {}): ReactElement {
    const props = defaultProps(overrides);
    const patch = {
        ...DEFAULT_PATCH,
        oscEngine: props.engine,
        oscWaveform: props.waveform,
        oscLevel: props.level,
        oscCoarse: props.coarse,
        oscFine: props.fine,
        pulseWidth: props.pulseWidth,
    };
    return <SourceRow rotaryKnob={props.rotaryKnob} patch={patch} onParam={props.onParam} />;
}

const widthKnob = () => screen.getByRole('button', { name: 'Pulse width' });

/** The layer and engine keys stand in a row of their own, above the section. */
function rowAndSection(overrides: Record<string, unknown> = {}): ReactElement {
    const props = defaultProps(overrides);
    return (
        <>
            <EngineRow
                activeLayer={props.activeLayer}
                numLayers={props.numLayers}
                engine={props.engine}
                onLayerChange={vi.fn()}
                onEngineChange={props.onEngineChange}
            />
            <OscillatorSection {...props} />
            {sourceRow(overrides)}
        </>
    );
}

const layerKey = (number: number) => screen.getByRole('button', { name: `Layer ${number}` });

describe('OscillatorSection', () => {
    it('identifies the selected layer and qualifies the waveform model', () => {
        const { rerender } = render(rowAndSection());
        expect(layerKey(1)).toHaveAttribute('aria-pressed', 'true');
        expect(layerKey(1)).not.toHaveAttribute('aria-disabled');
        expect(screen.getByText('Patch waveform model')).toBeInTheDocument();
        expect(screen.getByRole('img', { name: 'sawtooth oscillator waveform' })).toBeInTheDocument();
        expect(screen.queryByText('Patch settings may differ from individual layers')).not.toBeInTheDocument();
        rerender(rowAndSection({ activeLayer: 1, numLayers: 1, engine: 2 }));
        expect(layerKey(2)).toHaveAttribute('aria-pressed', 'true');
        expect(layerKey(2)).toHaveAttribute('aria-disabled', 'true');
        expect(layerKey(1)).toHaveAttribute('aria-pressed', 'false');
        expect(screen.getByText('Patch settings may differ from individual layers')).toBeInTheDocument();
        expect(
            screen.getByText('Stored patch waveform setting · model available for Wavetable and Analog')
        ).toBeInTheDocument();
        expect(screen.getByRole('group', { name: 'Oscillator waveform' })).toBeInTheDocument();
        expect(screen.queryByRole('img', { name: /oscillator waveform/u })).not.toBeInTheDocument();
    });

    it('qualifies the fixed square model while retaining the pulse-width control', () => {
        render(rowAndSection({ engine: 1, waveform: 2, pulseWidth: 0.2 }));
        expect(screen.getByText('Patch waveform model · pulse width not shown')).toBeInTheDocument();
        expect(screen.getByRole('img', { name: 'square oscillator waveform' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Analog' })).toHaveAttribute('aria-pressed', 'true');
        expect(
            screen.getAllByTestId('knob').find((candidate) => candidate.dataset.paramid === 'pulseWidth')
        ).toHaveAttribute('data-value', '0.2');
    });

    describe('engine selection', () => {
        it('routes an engine-chip click to onEngineChange with the clicked index', () => {
            const onEngineChange = vi.fn();
            render(rowAndSection({ onEngineChange }));
            // Wavetable is index 0, Granular index 4, Sampler index 6
            fireEvent.click(screen.getByText('Wavetable'));
            expect(onEngineChange).toHaveBeenLastCalledWith(0);
            fireEvent.click(screen.getByText('Granular'));
            expect(onEngineChange).toHaveBeenLastCalledWith(4);
            fireEvent.click(screen.getByText('Sampler'));
            expect(onEngineChange).toHaveBeenLastCalledWith(6);
        });
    });

    describe('waveform selection', () => {
        it('routes a waveform-chip click to onWaveformChange with the clicked index', () => {
            const onWaveformChange = vi.fn();
            render(<OscillatorSection {...defaultProps({ onWaveformChange })} />);
            // WAVEFORM_NAMES = ['Sine','Saw','Square','Triangle']
            fireEvent.click(screen.getByText('Saw'));
            expect(onWaveformChange).toHaveBeenLastCalledWith(1);
            fireEvent.click(screen.getByText('Triangle'));
            expect(onWaveformChange).toHaveBeenLastCalledWith(3);
        });
    });

    describe('pulse-width knob conditional gate', () => {
        it('dims the pulse-width control and says why unless engine is Analog(1) and waveform is Square(2)', () => {
            // Analog engine but Saw waveform → no effect
            const analogSaw = render(sourceRow({ engine: 1, waveform: 1 }));
            expect(widthKnob()).toHaveAttribute('data-dimmed', 'true');
            expect(widthKnob()).toHaveAccessibleDescription(NOT_SQUARE);
            analogSaw.unmount();

            // Square waveform but Wavetable engine → no effect
            render(sourceRow({ engine: 0, waveform: 2 }));
            expect(widthKnob()).toHaveAttribute('data-dimmed', 'true');
            expect(widthKnob()).toHaveAccessibleDescription(NOT_SQUARE);
        });

        it('shows the pulse-width control live and routes it when engine=Analog(1) and waveform=Square(2)', () => {
            const onParam = vi.fn();
            render(sourceRow({ engine: 1, waveform: 2, onParam }));
            expect(widthKnob()).toHaveAttribute('data-dimmed', 'false');
            expect(widthKnob()).not.toHaveAccessibleDescription();
            fireEvent.click(widthKnob());
            expect(onParam).toHaveBeenCalledExactlyOnceWith('pulseWidth', 0.9);
        });
    });

    describe('knob routing', () => {
        it('keeps coarse tune stepped while fine tune accepts fractional cents', () => {
            render(sourceRow());

            const knobs = screen.getAllByTestId('knob');
            const coarse = knobs.find((candidate) => candidate.dataset.paramid === 'oscCoarse');
            const fine = knobs.find((candidate) => candidate.dataset.paramid === 'oscFine');

            expect(coarse).toHaveAttribute('data-step', '1');
            expect(fine).toHaveAttribute('data-step', '0.1');
        });

        it('routes Level/Coarse/Fine knobs to their callbacks in order', () => {
            const onParam = vi.fn();
            render(sourceRow({ engine: 0, waveform: 1, onParam }));
            // order: Level(0), Coarse(1), Fine(2), the first three of the row
            const knobs = screen.getAllByTestId('knob');
            fireEvent.click(knobs[0]!);
            expect(onParam).toHaveBeenLastCalledWith('oscLevel', 0.9);
            fireEvent.click(knobs[1]!);
            expect(onParam).toHaveBeenLastCalledWith('oscCoarse', 0.9);
            fireEvent.click(knobs[2]!);
            expect(onParam).toHaveBeenLastCalledWith('oscFine', 0.9);
        });
    });

    describe('waveform key fallback', () => {
        it('renders without crashing when the rotaryKnob override is omitted (uses real RotaryKnob)', () => {
            const props = defaultProps({ rotaryKnob: undefined });
            delete (props as Record<string, unknown>).rotaryKnob;
            // Default-branch: real RotaryKnob is used. Must not throw.
            const { container } = render(<OscillatorSection {...props} />);
            expect(container.firstChild).toBeTruthy();
        });

        it('falls back to the sawtooth waveform when the index is out of range', () => {
            render(<OscillatorSection {...defaultProps({ waveform: 99 })} />);
            expect(screen.getByRole('img', { name: /^sawtooth oscillator waveform$/u })).toBeInTheDocument();
        });
    });
});
