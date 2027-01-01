import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { ProcessorParams } from '../ProcessorParams';

import type { ProcessorType } from '../../../models/ProcessorCatalog';

function renderFor(type: ProcessorType, overrides: Record<string, unknown> = {}) {
    const onSetParam = vi.fn();
    const onCommand = vi.fn();
    const utils = render(
        <ProcessorParams
            processorId="p1"
            processorType={type}
            onSetParam={onSetParam}
            onCommand={onCommand}
            {...overrides}
        />
    );
    return { onSetParam, onCommand, ...utils };
}

/**
 * The Sel component renders a <select> whose accessible name is a sibling span
 * (not an associated <label>), so getByRole('combobox', {name}) won't match.
 * Find the label span by text, walk up to its shared container, and grab the
 * select within it.
 */
function findSelectByLabelText(label: string): HTMLSelectElement {
    // Selector labels render as <span> siblings of the <select>; restrict the
    // text search to spans so option text (e.g. 'Curve' as a Mode option) can't
    // collide with a selector label of the same name.
    const labelEl = screen.getByText(label, { selector: 'span' });
    const container = labelEl.parentElement;
    if (!container) {
        throw new Error(`no container for label ${label}`);
    }
    const select = container.querySelector('select');
    if (!select) {
        throw new Error(`no select sibling of label ${label}`);
    }
    return select;
}

/** Assert a labeled <select> exists, then change it and assert the callback arg. */
function selectChange(label: string, optionText: string): void {
    const select = findSelectByLabelText(label);
    const options = Array.from(select.options).map((o) => o.textContent);
    expect(options).toContain(optionText);
    fireEvent.change(select, { target: { value: String(options.indexOf(optionText)) } });
}

function selectOptionTexts(label: string): string[] {
    return Array.from(findSelectByLabelText(label).options).map((o) => o.textContent);
}

function getKnobReadout(label: string): HTMLElement {
    const labelEl = screen.getByText(label, { selector: 'span' });
    const readout = labelEl.nextElementSibling;
    if (!(readout instanceof HTMLElement)) {
        throw new TypeError(`no readout element for knob ${label}`);
    }
    return readout;
}

function expectLegibleReadout(label: string, expectedText: string): void {
    const readout = getKnobReadout(label);
    expect(readout).toHaveTextContent(expectedText);
    expect(readout).toHaveClass('text-nano', 'text-foreground', 'font-mono', 'tabular-nums');
    expect(readout).not.toHaveClass('text-[5px]', 'text-muted-foreground/40');
}

describe('ProcessorParams', () => {
    it('binds controls to stored params, falling back to compiled defaults', () => {
        renderFor('arpeggiator', { params: { mode: 2, rate_denom: 16, gate: 1.2 } });

        // The select is controlled by the stored param, not the literal 0.
        expect(findSelectByLabelText('Mode').value).toBe('2');
        expect(findSelectByLabelText('Mode').selectedOptions[0]?.textContent).toBe('Up-Down');

        // Knobs expose the stored value through the slider role and persistent readouts.
        expect(screen.getByRole('slider', { name: 'Rate' })).toHaveAttribute('aria-valuenow', '16');
        expect(screen.getByRole('slider', { name: 'Gate' })).toHaveAttribute('aria-valuenow', '1.2');
        // swing has no stored value: the compiled default 0 shows through.
        expect(screen.getByRole('slider', { name: 'Swing' })).toHaveAttribute('aria-valuenow', '0');
        expectLegibleReadout('Rate', '16');
        expectLegibleReadout('Gate', '1.20');
        expectLegibleReadout('Swing', '0.00');
    });

    it('renders the arpeggiator controls and routes mode changes', () => {
        const { onSetParam } = renderFor('arpeggiator');
        expect(screen.getByText('Mode')).toBeInTheDocument();
        // 8 modes; changing to 'Chord' (index 6) routes through onSetParam.
        selectChange('Mode', 'Chord');
        expect(onSetParam).toHaveBeenCalledWith('p1', 'mode', 6);
    });

    it('renders all eight arpeggiator mode options in order', () => {
        renderFor('arpeggiator');
        expect(selectOptionTexts('Mode')).toEqual([
            'Up',
            'Down',
            'Up-Down',
            'Down-Up',
            'Random',
            'Order',
            'Chord',
            'Pattern',
        ]);
    });

    it('shows and edits saved Arpeggiator settings before and after a parameter refresh', () => {
        const retainedParams = { rate_denom: 16, octave_range: 3, octave_direction: 2, velocity_mode: 1 };
        const { onSetParam, onCommand, rerender } = renderFor('arpeggiator', {
            processorId: 'arp-saved',
            params: {
                ...retainedParams,
                gate: 1.2,
                swing: 0.34,
                fixed_velocity: 92,
                restart_mode: 0,
            },
        });
        const rate = screen.getByRole('slider', { name: 'Rate' });
        const gate = screen.getByRole('slider', { name: 'Gate' });
        const swing = screen.getByRole('slider', { name: 'Swing' });
        const octaves = screen.getByRole('slider', { name: 'Octaves' });
        const fixedVelocity = screen.getByRole('slider', { name: 'Fixed Vel' });
        expect(rate).toHaveAttribute('aria-valuenow', '16');
        expect(gate).toHaveAttribute('aria-valuenow', '1.2');
        expect(swing).toHaveAttribute('aria-valuenow', '0.34');
        expect(octaves).toHaveAttribute('aria-valuenow', '3');
        expect(fixedVelocity).toHaveAttribute('aria-valuenow', '92');
        expect(screen.getByRole('combobox', { name: 'Oct Dir' })).toHaveDisplayValue('Up-Down');
        expect(screen.getByRole('combobox', { name: 'Vel Mode' })).toHaveDisplayValue('Fixed');
        expect(screen.getByRole('combobox', { name: 'Restart' })).toHaveDisplayValue('Free');
        expect(onSetParam).not.toHaveBeenCalled();

        fireEvent.keyDown(rate, { key: 'ArrowDown' });
        fireEvent.keyUp(rate, { key: 'ArrowDown' });
        fireEvent.keyDown(gate, { key: 'ArrowUp' });
        fireEvent.keyUp(gate, { key: 'ArrowUp' });
        fireEvent.keyDown(swing, { key: 'ArrowDown' });
        fireEvent.keyUp(swing, { key: 'ArrowDown' });
        fireEvent.keyDown(octaves, { key: 'ArrowUp' });
        fireEvent.keyUp(octaves, { key: 'ArrowUp' });
        fireEvent.keyDown(fixedVelocity, { key: 'ArrowDown' });
        fireEvent.keyUp(fixedVelocity, { key: 'ArrowDown' });
        selectChange('Oct Dir', 'Down');
        selectChange('Vel Mode', 'Random');
        selectChange('Restart', 'On Bar');

        expect(onSetParam.mock.calls).toEqual([
            ['arp-saved', 'rate_denom', 15, true],
            ['arp-saved', 'rate_denom', 15, false],
            ['arp-saved', 'gate', 1.21, true],
            ['arp-saved', 'gate', 1.21, false],
            ['arp-saved', 'swing', 0.33, true],
            ['arp-saved', 'swing', 0.33, false],
            ['arp-saved', 'octave_range', 4, true],
            ['arp-saved', 'octave_range', 4, false],
            ['arp-saved', 'fixed_velocity', 91, true],
            ['arp-saved', 'fixed_velocity', 91, false],
            ['arp-saved', 'octave_direction', 1],
            ['arp-saved', 'velocity_mode', 2],
            ['arp-saved', 'restart_mode', 2],
        ]);

        onSetParam.mockClear();
        rerender(
            <ProcessorParams
                processorId="arp-saved"
                processorType="arpeggiator"
                params={{ ...retainedParams, gate: 0.63, fixed_velocity: 71, restart_mode: 1 }}
                onSetParam={onSetParam}
                onCommand={onCommand}
            />
        );

        expect(screen.getByRole('slider', { name: 'Gate' })).toBe(gate);
        expect(gate).toHaveAttribute('aria-valuenow', '0.63');
        expect(swing).toHaveAttribute('aria-valuenow', '0');
        expect(fixedVelocity).toHaveAttribute('aria-valuenow', '71');
        expect(screen.getByRole('combobox', { name: 'Restart' })).toHaveDisplayValue('On Note');
        expect(rate).toHaveAttribute('aria-valuenow', '16');
        expect(octaves).toHaveAttribute('aria-valuenow', '3');
        expect(screen.getByRole('combobox', { name: 'Oct Dir' })).toHaveDisplayValue('Up-Down');
        expect(screen.getByRole('combobox', { name: 'Vel Mode' })).toHaveDisplayValue('Fixed');
        expect(onSetParam).not.toHaveBeenCalled();

        fireEvent.keyDown(gate, { key: 'ArrowDown' });
        fireEvent.keyUp(gate, { key: 'ArrowDown' });
        fireEvent.keyDown(swing, { key: 'ArrowUp' });
        fireEvent.keyUp(swing, { key: 'ArrowUp' });
        fireEvent.keyDown(fixedVelocity, { key: 'ArrowUp' });
        fireEvent.keyUp(fixedVelocity, { key: 'ArrowUp' });
        selectChange('Restart', 'Free');
        expect(onSetParam.mock.calls).toEqual([
            ['arp-saved', 'gate', 0.62, true],
            ['arp-saved', 'gate', 0.62, false],
            ['arp-saved', 'swing', 0.01, true],
            ['arp-saved', 'swing', 0.01, false],
            ['arp-saved', 'fixed_velocity', 72, true],
            ['arp-saved', 'fixed_velocity', 72, false],
            ['arp-saved', 'restart_mode', 0],
        ]);
    });

    it('routes Chord Memory Learn and Clear All through the command callback', () => {
        const { onSetParam, onCommand } = renderFor('chordMemory');

        screen.getByRole('button', { name: 'Learn' }).click();
        screen.getByRole('button', { name: 'Clear All' }).click();

        expect(onCommand).toHaveBeenNthCalledWith(1, 'p1', 'learn');
        expect(onCommand).toHaveBeenNthCalledWith(2, 'p1', 'clear');
        expect(onSetParam).not.toHaveBeenCalled();
    });

    it('awaits a promise-returning command callback without throwing', () => {
        const onCommand = vi.fn(() => Promise.resolve());
        render(
            <ProcessorParams
                processorId="cm-2"
                processorType="chordMemory"
                onSetParam={vi.fn()}
                onCommand={onCommand}
            />
        );
        screen.getByRole('button', { name: 'Learn' }).click();
        expect(onCommand).toHaveBeenCalledWith('cm-2', 'learn');
    });

    it('swallows a rejecting command promise (no unhandled rejection)', () => {
        const onCommand = vi.fn(() => Promise.reject(new Error('boom')));
        render(
            <ProcessorParams
                processorId="cm-3"
                processorType="chordMemory"
                onSetParam={vi.fn()}
                onCommand={onCommand}
            />
        );
        screen.getByRole('button', { name: 'Clear All' }).click();
        expect(onCommand).toHaveBeenCalledWith('cm-3', 'clear');
    });

    it('renders the chord generator controls and routes chord_type changes', () => {
        const { onSetParam } = renderFor('chord');
        selectChange('Chord', 'Maj7');
        expect(onSetParam).toHaveBeenCalledWith('p1', 'chord_type', 7);
    });

    it('shows and edits saved Chord Generator voicing and strum settings across a parameter refresh', () => {
        const retainedParams = { chord_type: 8, strum_direction: 1 };
        const { onSetParam, onCommand, rerender } = renderFor('chord', {
            processorId: 'chord-saved',
            params: { ...retainedParams, voicing: 2, strum_ms: 27 },
        });
        const strum = screen.getByRole('slider', { name: 'Strum' });
        expect(screen.getByRole('combobox', { name: 'Chord' })).toHaveDisplayValue('Min7');
        expect(screen.getByRole('combobox', { name: 'Voicing' })).toHaveDisplayValue('Drop 3');
        expect(strum).toHaveAttribute('aria-valuenow', '27');
        expect(screen.getByRole('combobox', { name: 'Strum Dir' })).toHaveDisplayValue('Down');
        expect(onSetParam).not.toHaveBeenCalled();

        selectChange('Voicing', 'Spread');
        fireEvent.keyDown(strum, { key: 'Home' });
        fireEvent.keyUp(strum, { key: 'Home' });
        selectChange('Strum Dir', 'Up');

        expect(onSetParam.mock.calls).toEqual([
            ['chord-saved', 'voicing', 3],
            ['chord-saved', 'strum_ms', 0, true],
            ['chord-saved', 'strum_ms', 0, false],
            ['chord-saved', 'strum_direction', 0],
        ]);

        onSetParam.mockClear();
        rerender(
            <ProcessorParams
                processorId="chord-saved"
                processorType="chord"
                params={{ ...retainedParams, voicing: 1, strum_ms: 43 }}
                onSetParam={onSetParam}
                onCommand={onCommand}
            />
        );

        expect(screen.getByRole('slider', { name: 'Strum' })).toBe(strum);
        expect(strum).toHaveAttribute('aria-valuenow', '43');
        expect(screen.getByRole('combobox', { name: 'Voicing' })).toHaveDisplayValue('Drop 2');
        expect(screen.getByRole('combobox', { name: 'Chord' })).toHaveDisplayValue('Min7');
        expect(screen.getByRole('combobox', { name: 'Strum Dir' })).toHaveDisplayValue('Down');
        expect(onSetParam).not.toHaveBeenCalled();

        fireEvent.keyDown(strum, { key: 'ArrowDown' });
        fireEvent.keyUp(strum, { key: 'ArrowDown' });
        selectChange('Voicing', 'Close');
        expect(onSetParam.mock.calls).toEqual([
            ['chord-saved', 'strum_ms', 42, true],
            ['chord-saved', 'strum_ms', 42, false],
            ['chord-saved', 'voicing', 0],
        ]);
    });

    it('renders the scale quantizer controls and routes root/scale/remap changes', () => {
        const { onSetParam } = renderFor('scale');
        selectChange('Root', 'G');
        expect(onSetParam).toHaveBeenCalledWith('p1', 'root', 7);
        selectChange('Scale', 'Blues');
        expect(onSetParam).toHaveBeenCalledWith('p1', 'scale', 10);
        selectChange('Remap', 'Up');
        expect(onSetParam).toHaveBeenCalledWith('p1', 'remap_mode', 1);
    });

    it('renders all 14 scale options in the scale selector', () => {
        renderFor('scale');
        expect(selectOptionTexts('Scale')).toHaveLength(14);
    });

    it('renders the harmonizer controls and routes voice enable toggles', () => {
        const { onSetParam } = renderFor('harmonizer');
        selectChange('V2', 'On');
        expect(onSetParam).toHaveBeenCalledWith('p1', 'voice1_enabled', 1);
        expectLegibleReadout('Voice 1', '2deg');
        expectLegibleReadout('Voice 2', '4deg');
    });

    it('renders the repeater controls', () => {
        renderFor('repeater');
        expect(screen.getByText('Repeats')).toBeInTheDocument();
        expect(screen.getByText('Decay')).toBeInTheDocument();
        expect(screen.getByText('Pitch')).toBeInTheDocument();
    });

    it('shows saved repeater values and routes a keyboard edit with the processor identity', () => {
        const onSetParam = vi.fn();
        const onCommand = vi.fn();
        const { rerender } = render(
            <ProcessorParams
                processorId="repeater-saved"
                processorType="repeater"
                params={{ repeat_count: 5, decay: 0.37 }}
                onSetParam={onSetParam}
                onCommand={onCommand}
            />
        );

        const repeats = screen.getByRole('slider', { name: 'Repeats' });
        const decay = screen.getByRole('slider', { name: 'Decay' });
        expect(repeats).toHaveAttribute('aria-valuenow', '5');
        expect(decay).toHaveAttribute('aria-valuenow', '0.37');

        fireEvent.keyDown(decay, { key: 'ArrowUp' });
        fireEvent.keyUp(decay, { key: 'ArrowUp' });

        expect(onSetParam.mock.calls).toEqual([
            ['repeater-saved', 'decay', 0.38, true],
            ['repeater-saved', 'decay', 0.38, false],
        ]);

        onSetParam.mockClear();
        rerender(
            <ProcessorParams
                processorId="repeater-saved"
                processorType="repeater"
                params={{ repeat_count: 5, decay: 0.62 }}
                onSetParam={onSetParam}
                onCommand={onCommand}
            />
        );

        expect(screen.getByRole('slider', { name: 'Decay' })).toBe(decay);
        expect(repeats).toHaveAttribute('aria-valuenow', '5');
        expect(decay).toHaveAttribute('aria-valuenow', '0.62');

        fireEvent.keyDown(decay, { key: 'ArrowUp' });
        fireEvent.keyUp(decay, { key: 'ArrowUp' });

        expect(onSetParam.mock.calls).toEqual([
            ['repeater-saved', 'decay', 0.63, true],
            ['repeater-saved', 'decay', 0.63, false],
        ]);
    });

    it('renders the velocity processor controls and routes mode/curve changes', () => {
        const { onSetParam } = renderFor('velocity');
        selectChange('Mode', 'Curve');
        expect(onSetParam).toHaveBeenCalledWith('p1', 'mode', 4);
        selectChange('Curve', 'Hard');
        expect(onSetParam).toHaveBeenCalledWith('p1', 'curve', 2);
    });

    it('renders the humanizer controls and lists all five feel presets', () => {
        renderFor('humanizer');
        expect(selectOptionTexts('Feel')).toEqual(['Tight', 'Loose', 'Drunk', 'Rushed', 'Laid Back']);
    });

    it('shows saved humanizer feel and timing settings and routes their edits', () => {
        const { onSetParam } = renderFor('humanizer', {
            processorId: 'humanizer-saved',
            params: { preset: 2, timing_sigma_ms: 7.5, vel_sigma: 14, timing_mean_ms: -3.5 },
        });

        const feel = screen.getByRole('combobox', { name: 'Feel' });
        const timing = screen.getByRole('slider', { name: 'Time Jitter' });
        const velocity = screen.getByRole('slider', { name: 'Vel Jitter' });
        const offset = screen.getByRole('slider', { name: 'Offset' });

        expect(feel).toHaveDisplayValue('Drunk');
        expect(timing).toHaveAttribute('aria-valuenow', '7.5');
        expect(velocity).toHaveAttribute('aria-valuenow', '14');
        expect(offset).toHaveAttribute('aria-valuenow', '-3.5');

        fireEvent.keyDown(timing, { key: 'ArrowUp' });
        fireEvent.keyUp(timing, { key: 'ArrowUp' });
        fireEvent.keyDown(velocity, { key: 'ArrowDown' });
        fireEvent.keyUp(velocity, { key: 'ArrowDown' });
        fireEvent.keyDown(offset, { key: 'ArrowUp' });
        fireEvent.keyUp(offset, { key: 'ArrowUp' });
        fireEvent.change(feel, { target: { value: '4' } });

        expect(onSetParam.mock.calls).toEqual([
            ['humanizer-saved', 'timing_sigma_ms', 8, true],
            ['humanizer-saved', 'timing_sigma_ms', 8, false],
            ['humanizer-saved', 'vel_sigma', 13, true],
            ['humanizer-saved', 'vel_sigma', 13, false],
            ['humanizer-saved', 'timing_mean_ms', -3, true],
            ['humanizer-saved', 'timing_mean_ms', -3, false],
            ['humanizer-saved', 'preset', 4],
        ]);
    });

    it('renders the note filter controls and routes the invert toggle', () => {
        const { onSetParam } = renderFor('filter');
        selectChange('Invert', 'On');
        expect(onSetParam).toHaveBeenCalledWith('p1', 'invert', 1);
    });

    it('shows the saved note filter ranges and settles each range edit on its own parameter', () => {
        const onSetParam = vi.fn();
        const onCommand = vi.fn();
        const { rerender } = render(
            <ProcessorParams
                processorId="filter-saved"
                processorType="filter"
                params={{ note_min: 36, note_max: 94, vel_min: 12, vel_max: 103 }}
                onSetParam={onSetParam}
                onCommand={onCommand}
            />
        );

        const low = screen.getByRole('slider', { name: 'Low' });
        const high = screen.getByRole('slider', { name: 'High' });
        const velocityMin = screen.getByRole('slider', { name: 'Vel Min' });
        const velocityMax = screen.getByRole('slider', { name: 'Vel Max' });

        expect(low).toHaveAttribute('aria-valuenow', '36');
        expect(high).toHaveAttribute('aria-valuenow', '94');
        expect(velocityMin).toHaveAttribute('aria-valuenow', '12');
        expect(velocityMax).toHaveAttribute('aria-valuenow', '103');
        expectLegibleReadout('Low', 'C2');
        expectLegibleReadout('High', 'A#6');

        fireEvent.keyDown(low, { key: 'ArrowUp' });
        fireEvent.keyUp(low, { key: 'ArrowUp' });
        fireEvent.keyDown(high, { key: 'ArrowDown' });
        fireEvent.keyUp(high, { key: 'ArrowDown' });
        fireEvent.keyDown(velocityMin, { key: 'ArrowUp' });
        fireEvent.keyUp(velocityMin, { key: 'ArrowUp' });
        fireEvent.keyDown(velocityMax, { key: 'ArrowDown' });
        fireEvent.keyUp(velocityMax, { key: 'ArrowDown' });

        expect(onSetParam.mock.calls).toEqual([
            ['filter-saved', 'note_min', 37, true],
            ['filter-saved', 'note_min', 37, false],
            ['filter-saved', 'note_max', 93, true],
            ['filter-saved', 'note_max', 93, false],
            ['filter-saved', 'vel_min', 13, true],
            ['filter-saved', 'vel_min', 13, false],
            ['filter-saved', 'vel_max', 102, true],
            ['filter-saved', 'vel_max', 102, false],
        ]);

        onSetParam.mockClear();
        rerender(
            <ProcessorParams
                processorId="filter-saved"
                processorType="filter"
                params={{ note_min: 127, note_max: 0, vel_min: 12, vel_max: 103 }}
                onSetParam={onSetParam}
                onCommand={onCommand}
            />
        );

        expect(high).toHaveAttribute('aria-valuenow', '0');
        expectLegibleReadout('Low', 'G9');
        expectLegibleReadout('High', 'C-1');
        fireEvent.keyDown(high, { key: 'ArrowUp' });
        fireEvent.keyUp(high, { key: 'ArrowUp' });
        expect(onSetParam.mock.calls).toEqual([
            ['filter-saved', 'note_max', 1, true],
            ['filter-saved', 'note_max', 1, false],
        ]);
    });

    it('renders default note filter Low and High readouts as MIDI note names', () => {
        renderFor('filter');
        const lowReadout = getKnobReadout('Low');
        const highReadout = getKnobReadout('High');
        expect(lowReadout).toHaveTextContent('C-1');
        expect(lowReadout).toHaveClass('text-nano', 'text-foreground', 'font-mono', 'tabular-nums');
        expect(lowReadout).not.toHaveClass('text-[5px]', 'text-muted-foreground/40');
        expect(highReadout).toHaveTextContent('G9');
        expect(highReadout).toHaveClass('text-nano', 'text-foreground', 'font-mono', 'tabular-nums');
        expect(highReadout).not.toHaveClass('text-[5px]', 'text-muted-foreground/40');
    });

    it('renders the transposer controls', () => {
        const { onSetParam, onCommand, rerender } = renderFor('transposer');
        expect(screen.getByText('Semi')).toBeInTheDocument();
        expect(screen.getByText('Oct')).toBeInTheDocument();
        expect(screen.getByText('Random')).toBeInTheDocument();
        expectLegibleReadout('Oct', '0oct');

        const oct = screen.getByRole('slider', { name: 'Oct' });
        fireEvent.keyDown(oct, { key: 'ArrowUp' });
        fireEvent.keyUp(oct, { key: 'ArrowUp' });
        expect(onSetParam).toHaveBeenCalledWith('p1', 'octaves', 1, false);

        rerender(
            <ProcessorParams
                processorId="p1"
                processorType="transposer"
                params={{ octaves: 1 }}
                onSetParam={onSetParam}
                onCommand={onCommand}
            />
        );
        expectLegibleReadout('Oct', '1oct');
        fireEvent.blur(oct);
        expectLegibleReadout('Oct', '1oct');
    });

    it('renders the CC generator controls and routes shape changes', () => {
        const { onSetParam } = renderFor('ccGenerator');
        selectChange('Shape', 'Saw↓');
        expect(onSetParam).toHaveBeenCalledWith('p1', 'shape', 4);
    });

    it('renders the euclidean generator controls', () => {
        renderFor('euclidean');
        expect(screen.getByText('Hits')).toBeInTheDocument();
        expect(screen.getByText('Steps')).toBeInTheDocument();
        expect(screen.getByText('Rotate')).toBeInTheDocument();
        expectLegibleReadout('Note', 'C4');
    });

    it('shows saved Euclidean values including zero and routes a keyboard edit with the processor identity', () => {
        const onSetParam = vi.fn();
        const onCommand = vi.fn();
        const { rerender } = render(
            <ProcessorParams
                processorId="euclidean-saved"
                processorType="euclidean"
                params={{ hits: 3, rotation: 7 }}
                onSetParam={onSetParam}
                onCommand={onCommand}
            />
        );

        const hits = screen.getByRole('slider', { name: 'Hits' });
        const rotate = screen.getByRole('slider', { name: 'Rotate' });
        expect(hits).toHaveAttribute('aria-valuenow', '3');
        expect(rotate).toHaveAttribute('aria-valuenow', '7');

        fireEvent.keyDown(hits, { key: 'ArrowUp' });
        fireEvent.keyUp(hits, { key: 'ArrowUp' });

        expect(onSetParam.mock.calls).toEqual([
            ['euclidean-saved', 'hits', 4, true],
            ['euclidean-saved', 'hits', 4, false],
        ]);

        onSetParam.mockClear();
        rerender(
            <ProcessorParams
                processorId="euclidean-saved"
                processorType="euclidean"
                params={{ hits: 0, rotation: 7 }}
                onSetParam={onSetParam}
                onCommand={onCommand}
            />
        );

        expect(screen.getByRole('slider', { name: 'Hits' })).toBe(hits);
        expect(hits).toHaveAttribute('aria-valuenow', '0');
        expect(rotate).toHaveAttribute('aria-valuenow', '7');

        fireEvent.keyDown(hits, { key: 'ArrowUp' });
        fireEvent.keyUp(hits, { key: 'ArrowUp' });

        expect(onSetParam.mock.calls).toEqual([
            ['euclidean-saved', 'hits', 1, true],
            ['euclidean-saved', 'hits', 1, false],
        ]);
    });

    it('renders the markov controls and the hold-notes hint', () => {
        renderFor('markov');
        expect(screen.getByText('Rate')).toBeInTheDocument();
        expect(screen.getByText('Hold notes to set states')).toBeInTheDocument();
    });

    it('renders the mutation engine controls', () => {
        renderFor('mutation');
        expect(screen.getByText('Depth')).toBeInTheDocument();
        expect(screen.getByText('Rate')).toBeInTheDocument();
    });

    it('renders MIDI-owned groove templates and routes selection through the assignment callback', () => {
        const onSetParam = vi.fn();
        const onSetGrooveTemplate = vi.fn();
        render(
            <ProcessorParams
                processorId="groove-1"
                processorType="groove"
                onSetParam={onSetParam}
                onCommand={vi.fn()}
                grooveTemplates={[
                    { id: 'groove-straight', name: 'Straight' },
                    { id: 'pocket-1', name: 'Pocket' },
                ]}
                selectedGrooveTemplateId="groove-straight"
                grooveAmount={0.75}
                onSetGrooveTemplate={onSetGrooveTemplate}
            />
        );

        fireEvent.change(screen.getByRole('combobox', { name: 'Groove template' }), {
            target: { value: 'pocket-1' },
        });

        const amountSlider = screen.getByRole('slider', { name: 'Amount' });
        fireEvent.pointerDown(amountSlider, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(amountSlider, { pointerId: 1, clientY: 80 });

        // Transient moves preview through the assignment route with the
        // transient flag; the gesture's settled value is the single commit
        // (#2111). The amount knob never reaches onSetParam — that action
        // refuses the groove amount so the gesture cannot record twice.
        expect(onSetParam).not.toHaveBeenCalled();

        fireEvent.pointerUp(amountSlider, { pointerId: 1 });

        // The knob settles against the template the CONTROLLED prop still
        // names — the select's mock above recorded the choice but did not
        // re-render the component with a new selectedGrooveTemplateId.
        expect(onSetGrooveTemplate).toHaveBeenCalledWith('groove-1', 'groove-straight', expect.any(Number), true);
        expect(onSetGrooveTemplate).toHaveBeenLastCalledWith('groove-1', 'groove-straight', expect.any(Number), false);
        expect(onSetGrooveTemplate).toHaveBeenCalledWith('groove-1', 'pocket-1');
        expect(onSetParam).not.toHaveBeenCalledWith('groove-1', 'template', expect.any(Number));
    });

    it('swallows a rejecting groove-template assignment promise', () => {
        const onSetGrooveTemplate = vi.fn(() => Promise.reject(new Error('nope')));
        render(
            <ProcessorParams
                processorId="groove-2"
                processorType="groove"
                onSetParam={vi.fn()}
                onCommand={vi.fn()}
                grooveTemplates={[{ id: 't1', name: 'T1' }]}
                selectedGrooveTemplateId="t1"
                onSetGrooveTemplate={onSetGrooveTemplate}
            />
        );
        fireEvent.change(screen.getByRole('combobox', { name: 'Groove template' }), { target: { value: 't1' } });
        expect(onSetGrooveTemplate).toHaveBeenCalledWith('groove-2', 't1');
    });

    it('returns null for an unknown processor type', () => {
        const { container } = renderFor('unknown' as ProcessorType);
        expect(container.firstChild).toBeNull();
    });

    it('drives a knob via keyboard and routes the changed value through onSetParam', () => {
        // The real RotaryKnob is role=slider, keyboard-driven. ArrowUp streams
        // a transient preview on keydown and settles once (isTransient false)
        // on keyup, which the ProcessorParams K component routes to onSetParam
        // for the single guarded dispatch (#2111).
        const { onSetParam } = renderFor('transposer');
        const slider = screen.getByRole('slider', { name: 'Semi' });
        fireEvent.keyDown(slider, { key: 'ArrowUp' });
        fireEvent.keyUp(slider, { key: 'ArrowUp' });
        expect(onSetParam).toHaveBeenLastCalledWith('p1', 'semitones', expect.any(Number), false);
        expect(onSetParam.mock.calls[0]?.[1]).toBe('semitones');
    });

    it('gives processor selects accessible names and 24 pixel semantic-text targets', () => {
        renderFor('arpeggiator');

        const select = screen.getByRole('combobox', { name: 'Mode' });
        expect(select).toHaveClass('h-6', 'text-[length:var(--text-nano)]');
        expect(select).not.toHaveClass('h-4', 'text-[6px]');
    });

    it('gives the groove template the same operable select treatment', () => {
        renderFor('groove', { grooveTemplates: [{ id: 'straight', name: 'Straight' }] });

        expect(screen.getByRole('combobox', { name: 'Groove template' })).toHaveClass(
            'h-6',
            'text-[length:var(--text-nano)]'
        );
    });
});
