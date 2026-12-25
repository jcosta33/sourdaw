/**
 * The knobs of the Envelopes tab as a user and a screen reader meet them: their names, order, values, ranges,
 * defaults and what each writes.
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EnvelopeSection } from '../EnvelopeSection';
import { LfoSection } from '../LfoSection';

afterEach(cleanup);

const onAmpChange = vi.fn();
const onFilterChange = vi.fn();

function renderEnvelopes() {
    return render(
        <EnvelopeSection
            ampA={0.12}
            ampD={0.34}
            ampS={0.6}
            ampR={2.5}
            filterA={0.05}
            filterD={1.2}
            filterS={0.4}
            filterR={0.25}
            onAmpChange={onAmpChange}
            onFilterChange={onFilterChange}
        />
    );
}

/** Name, printed name, value, spoken value, range, and the value a reset returns to. */
const ENVELOPE_KNOBS = [
    ['Amp attack', 'Attack', 0.12, '120 ms', 0.001, 5, 0.01],
    ['Amp decay', 'Decay', 0.34, '340 ms', 0.001, 5, 0.2],
    ['Amp sustain', 'Sustain', 0.6, '60%', 0, 1, 0.7],
    ['Amp release', 'Release', 2.5, '2500 ms', 0.001, 10, 0.3],
    ['Filter attack', 'Attack', 0.05, '50 ms', 0.001, 5, 0.01],
    ['Filter decay', 'Decay', 1.2, '1200 ms', 0.001, 5, 0.3],
    ['Filter sustain', 'Sustain', 0.4, '40%', 0, 1, 0],
    ['Filter release', 'Release', 0.25, '250 ms', 0.001, 10, 0.3],
] as const;

describe('envelope knobs', () => {
    it('stand in two named groups, in the order of the stages', () => {
        renderEnvelopes();
        const names = (group: string) =>
            within(screen.getByRole('group', { name: group }))
                .getAllByRole('slider')
                .map((knob) => knob.getAttribute('aria-label'));

        expect(names('Amp envelope')).toEqual(['Amp attack', 'Amp decay', 'Amp sustain', 'Amp release']);
        expect(names('Filter envelope')).toEqual([
            'Filter attack',
            'Filter decay',
            'Filter sustain',
            'Filter release',
        ]);
    });

    it.each(ENVELOPE_KNOBS)('gives %s its value and range', (name, printed, value, spoken, min, max) => {
        renderEnvelopes();
        const knob = screen.getByRole('slider', { name });

        expect(knob).toHaveAttribute('aria-valuenow', String(value));
        expect(knob).toHaveAttribute('aria-valuetext', spoken);
        expect(knob).toHaveAttribute('aria-valuemin', String(min));
        expect(knob).toHaveAttribute('aria-valuemax', String(max));
        expect(knob.closest('[data-slot="device-knob"]')).toHaveTextContent(printed);
    });

    it.each(ENVELOPE_KNOBS)('returns %s to its own default', (name, _printed, _value, _spoken, _min, _max, reset) => {
        onAmpChange.mockClear();
        onFilterChange.mockClear();
        renderEnvelopes();

        fireEvent.doubleClick(screen.getByRole('slider', { name }));

        const [envelope, stage] = name.split(' ');
        const key = `${envelope!.toLowerCase()}${stage![0]!.toUpperCase()}${stage!.slice(1)}`;
        const write = envelope === 'Amp' ? onAmpChange : onFilterChange;
        expect(write.mock.calls).toEqual([[key, reset]]);
    });
});

const onRateChange = vi.fn();
const onPitchAmountChange = vi.fn();
const onFilterAmountChange = vi.fn();

const LFO_KNOBS = [
    ['LFO rate', 'Rate', 2, '2.0 Hz', 0, 20, onRateChange],
    ['LFO to pitch', 'Pitch', 0.25, '+25%', -1, 1, onPitchAmountChange],
    ['LFO to filter', 'Filter', -0.4, '−40%', -1, 1, onFilterAmountChange],
] as const;

describe('LFO knobs', () => {
    function renderLfo() {
        return render(
            <LfoSection
                rate={2}
                shape={0}
                pitchAmount={0.25}
                filterAmount={-0.4}
                onRateChange={onRateChange}
                onShapeChange={vi.fn()}
                onPitchAmountChange={onPitchAmountChange}
                onFilterAmountChange={onFilterAmountChange}
            />
        );
    }

    it('stand in the LFO group, in order, with its shapes', () => {
        renderLfo();
        const group = within(screen.getByRole('group', { name: 'LFO' }));

        expect(group.getAllByRole('slider').map((knob) => knob.getAttribute('aria-label'))).toEqual(
            LFO_KNOBS.map(([name]) => name)
        );
        expect(group.getAllByRole('button').map((key) => key.textContent)).toEqual([
            'Sine',
            'Triangle',
            'Saw',
            'Square',
        ]);
    });

    it.each(LFO_KNOBS)(
        'gives %s its value and range, and resets it to 0',
        (name, printed, value, spoken, min, max, write) => {
            write.mockClear();
            renderLfo();
            const knob = screen.getByRole('slider', { name });

            expect(knob).toHaveAttribute('aria-valuenow', String(value));
            expect(knob).toHaveAttribute('aria-valuetext', spoken);
            expect(knob).toHaveAttribute('aria-valuemin', String(min));
            expect(knob).toHaveAttribute('aria-valuemax', String(max));
            expect(knob.closest('[data-slot="device-knob"]')).toHaveTextContent(printed);

            fireEvent.doubleClick(knob);
            expect(write.mock.calls[0]![0]).toBe(0);
        }
    );
});
