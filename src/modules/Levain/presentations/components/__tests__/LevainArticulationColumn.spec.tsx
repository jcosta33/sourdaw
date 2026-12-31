import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ARTICULATION_ID_BY_TYPE, createDefaultPatch, type ArticulationType } from '../../../models/LevainPatch';
import { LevainArticulationColumn } from '../LevainArticulationColumn';

import type { LevainBankRecording, LevainBankSummary } from '../../../models/LevainBankSummary';

const PATCH = createDefaultPatch('violin-1');

function recording(type: ArticulationType, loVel: number, take: number): LevainBankRecording {
    const hiVel = loVel === 0 ? 63 : 127;
    return { articulationId: ARTICULATION_ID_BY_TYPE[type], rootNote: 60, loKey: 60, hiKey: 61, loVel, hiVel, take };
}

/** Long in two loudness layers, Spiccato in two layers of two takes, and one Pizzicato. */
const BANK: LevainBankSummary = {
    instrumentId: 'violin-1',
    recordings: [
        recording('sustain', 0, 0),
        recording('sustain', 64, 0),
        recording('spiccato', 0, 0),
        recording('spiccato', 0, 1),
        recording('spiccato', 64, 0),
        recording('spiccato', 64, 1),
        recording('pizzicato', 0, 0),
    ],
    recordedSlurs: false,
};

function renderColumn(overrides: Partial<Parameters<typeof LevainArticulationColumn>[0]> = {}) {
    const onSelect = vi.fn();
    render(
        <LevainArticulationColumn
            bank={BANK}
            instrumentName="Solo Violin"
            articulations={PATCH.articulations}
            current="spiccato"
            currentDisplay="Spiccato"
            dynamics={0.5}
            loading={false}
            onSelect={onSelect}
            {...overrides}
        />
    );
    return { onSelect, column: screen.getByRole('region', { name: 'Articulation' }) };
}

describe('LevainArticulationColumn', () => {
    it('gives each recorded articulation a row with its layers, takes and recordings', () => {
        const { column } = renderColumn();
        const row = (name: string): HTMLElement => within(column).getByRole('button', { name });

        expect(row('Long')).toHaveAccessibleDescription('2 layers, 1 take, 2 recordings');
        expect(row('Spiccato')).toHaveAccessibleDescription('2 layers, 2 takes, 4 recordings');
        expect(row('Pizzicato')).toHaveAccessibleDescription('1 layer, 1 take, 1 recording');
        for (const caption of ['Layers', 'Takes', 'Recordings']) {
            expect(within(column).getByText(caption)).toBeInTheDocument();
        }
    });

    it('marks each row with the colour of how its articulation is played', () => {
        const { column } = renderColumn();
        const row = (name: string): HTMLElement => within(column).getByRole('button', { name });

        expect(row('Long')).toHaveClass('[--part-color:var(--color-part-sage)]');
        expect(row('Spiccato')).toHaveClass('[--part-color:var(--color-device-levain)]');
        expect(row('Pizzicato')).toHaveClass('[--part-color:var(--color-part-amber)]');
    });

    it('keeps the articulations without a recording choosable under the instrument’s name', () => {
        const { column, onSelect } = renderColumn();
        const unrecorded = within(column).getByRole('group', { name: 'Not recorded for Solo Violin' });
        const recorded = new Set(['Long', 'Spiccato', 'Pizzicato']);
        const rest = PATCH.articulations.filter((entry) => entry.enabled && !recorded.has(entry.name));

        expect(
            within(unrecorded)
                .getAllByRole('button')
                .map((button) => button.textContent)
        ).toEqual(rest.map((entry) => entry.name));

        fireEvent.click(within(unrecorded).getByRole('button', { name: 'Staccato' }));
        fireEvent.click(within(column).getByRole('button', { name: 'Long' }));

        expect(onSelect.mock.calls).toEqual([['staccato'], ['sustain']]);
    });

    it('presses only the chosen articulation', () => {
        const { column } = renderColumn({ current: 'staccato' });

        const pressed = within(column).getAllByRole('button', { pressed: true });

        expect(pressed.map((button) => button.textContent)).toEqual(['Staccato']);
    });

    it('offers every articulation by name while the recordings are not known', () => {
        const { column } = renderColumn({ bank: null });
        const offered = PATCH.articulations.filter((entry) => entry.enabled);

        expect(
            within(column)
                .getAllByRole('button')
                .map((button) => button.textContent)
        ).toEqual(offered.map((entry) => entry.name));
        expect(within(column).queryByText(/Not recorded/u)).not.toBeInTheDocument();
        expect(within(column).queryByText('Recordings')).not.toBeInTheDocument();
    });

    it('gives no row to a recorded articulation the patch does not list', () => {
        const articulations = PATCH.articulations.filter((entry) => entry.type !== 'pizzicato');
        const { column } = renderColumn({ articulations });

        expect(within(column).queryByRole('button', { name: /pizzicato/iu })).not.toBeInTheDocument();
        expect(within(column).getByRole('button', { name: 'Spiccato' })).toBeInTheDocument();
    });

    it('leaves out an articulation the instrument does not offer, recorded or not', () => {
        const articulations = PATCH.articulations.map((entry) => ({
            ...entry,
            enabled: entry.type !== 'pizzicato' && entry.type !== 'staccato',
        }));
        const { column } = renderColumn({ articulations });

        expect(within(column).queryByRole('button', { name: 'Pizzicato' })).not.toBeInTheDocument();
        expect(within(column).queryByRole('button', { name: 'Staccato' })).not.toBeInTheDocument();
        expect(within(column).getByRole('button', { name: 'Spiccato' })).toBeInTheDocument();
    });
});
