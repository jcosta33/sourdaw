import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ARTICULATION_ID_BY_TYPE, createDefaultPatch } from '../../../models/LevainPatch';
import { LevainHall, type LevainHallProps } from '../LevainHall';

import type { LevainBankSummary } from '../../../models/LevainBankSummary';

const KEYS = { rootNote: 60, loKey: 60, hiKey: 61, take: 0 };

const BANK: LevainBankSummary = {
    instrumentId: 'violin-1',
    recordings: [
        { articulationId: 0, ...KEYS, loVel: 0, hiVel: 63 },
        { articulationId: 0, ...KEYS, loVel: 64, hiVel: 127 },
        { articulationId: 10, ...KEYS, loVel: 0, hiVel: 127 },
    ],
    recordedSlurs: false,
};

function renderHall(overrides: Partial<LevainHallProps> = {}) {
    const onChooseArticulation = vi.fn();
    const view = render(
        <LevainHall
            articulations={createDefaultPatch('violin-1').articulations}
            bank={BANK}
            currentArticulation="sustain"
            dynamics={0.5}
            instrumentName="Solo Violin"
            loadError={null}
            loadProgress={null}
            status="Samples ready"
            onChooseArticulation={onChooseArticulation}
            {...overrides}
        />
    );
    return { ...view, onChooseArticulation };
}

function seats(container: HTMLElement): Element[] {
    return [...container.querySelectorAll('[data-seat]')];
}

describe('LevainHall', () => {
    it('is one labelled picture of the loaded recordings', () => {
        const { container } = renderHall();

        expect(
            screen.getByRole('img', { name: '3 recordings of Solo Violin by key, articulation and dynamic layer' })
        ).toBeInTheDocument();
        expect(seats(container)).toHaveLength(3);
        expect(screen.getByText('2 of 3 recordings')).toBeInTheDocument();
        expect(screen.getByText('Each seat is one recording')).toBeInTheDocument();
        expect(screen.getByText('Samples ready')).toBeInTheDocument();
    });

    it('colours each block by how its articulation is played', () => {
        const spiccato = { articulationId: ARTICULATION_ID_BY_TYPE.spiccato, ...KEYS, loVel: 0, hiVel: 127 };
        const { container } = renderHall({ bank: { ...BANK, recordings: [...BANK.recordings, spiccato] } });

        const classes = new Map(
            [...container.querySelectorAll('g.cursor-pointer')].map((block) => [
                block.querySelector('textPath')?.textContent,
                block.getAttribute('class'),
            ])
        );

        expect(classes.get('Long')).toContain('[--part-color:var(--color-levain-held)]');
        expect(classes.get('Spiccato')).toContain('[--part-color:var(--color-device-levain)]');
        expect(classes.get('Pizzicato')).toContain('[--part-color:var(--color-levain-pluck)]');
    });

    it('shows a load error in place of the chosen articulation', () => {
        renderHall({ loadError: 'Sample load failed' });

        expect(screen.getByRole('alert')).toHaveTextContent('Sample load failed');
        expect(screen.queryByText('2 of 3 recordings')).not.toBeInTheDocument();
    });

    it('says there is no bank and keeps the status', () => {
        renderHall({ bank: null, status: 'No bank' });

        expect(screen.getByText('No recordings loaded')).toBeInTheDocument();
        expect(screen.getByText('No bank')).toBeInTheDocument();
        expect(screen.queryByRole('img')).not.toBeInTheDocument();
    });

    it('chooses the articulation of the block that is clicked', () => {
        const { onChooseArticulation } = renderHall();

        fireEvent.click(screen.getByText('Pizzicato'));

        expect(onChooseArticulation).toHaveBeenCalledExactlyOnceWith('pizzicato');
    });

    it('names the seat under the pointer until the pointer leaves it', () => {
        const { container } = renderHall();
        const front = seats(container)[0]!;

        fireEvent.pointerEnter(front);
        expect(screen.getByText('Long, C4 to C♯4, soft')).toBeInTheDocument();

        fireEvent.pointerLeave(front);
        expect(screen.queryByText('Long, C4 to C♯4, soft')).not.toBeInTheDocument();
    });

    it('fills seats from the lowest key as the bank loads', () => {
        const high = { articulationId: 0, rootNote: 90, loKey: 90, hiKey: 91, loVel: 0, hiVel: 127, take: 0 };
        const { container } = renderHall({
            bank: { ...BANK, recordings: [...BANK.recordings, high] },
            loadProgress: 0.5,
        });

        expect(seats(container)).toHaveLength(3);
    });
});
