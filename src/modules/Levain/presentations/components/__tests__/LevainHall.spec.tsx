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

const ARTICULATIONS = createDefaultPatch('violin-1').articulations;

function renderHall(overrides: Partial<LevainHallProps> = {}) {
    const onChooseArticulation = vi.fn();
    const view = render(
        <LevainHall
            articulations={ARTICULATIONS}
            offered={ARTICULATIONS}
            bank={BANK}
            currentArticulation="sustain"
            dynamics={0.5}
            instrumentName="Solo Violin"
            loadFailure={null}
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
        expect(screen.getByRole('button', { name: 'About the seats' })).toBeInTheDocument();
        expect(screen.getByText('Each seat is one recording.')).toBeInTheDocument();
        expect(screen.getByText('Samples ready')).toBeInTheDocument();
    });

    it('colours each block by how its articulation is played', () => {
        const families = [
            ['sustain', '--color-part-sage'],
            ['tremolo', '--color-part-sage'],
            ['trill-half', '--color-part-sage'],
            ['legato', '--color-part-sage'],
            ['spiccato', '--color-device-levain'],
            ['staccato', '--color-device-levain'],
            ['pizzicato', '--color-part-amber'],
        ] as const;
        const recordings = families.map(([type]) => ({
            articulationId: ARTICULATION_ID_BY_TYPE[type],
            ...KEYS,
            loVel: 0,
            hiVel: 127,
        }));
        const { container } = renderHall({ bank: { ...BANK, recordings } });

        for (const [type, colour] of families) {
            const seat = container.querySelector(`[data-seat^="${ARTICULATION_ID_BY_TYPE[type]}:"]`)!;
            expect(seat.closest('[class*="--part-color"]'), type).toHaveClass(`[--part-color:var(${colour})]`);
        }
    });

    it('lights a held block sage, a short block coral and a plucked block amber', () => {
        const families = [
            ['sustain', '--color-part-sage'],
            ['spiccato', '--color-device-levain'],
            ['pizzicato', '--color-part-amber'],
        ] as const;
        const spiccato = { articulationId: ARTICULATION_ID_BY_TYPE.spiccato, ...KEYS, loVel: 0, hiVel: 127 };
        const bank = { ...BANK, recordings: [...BANK.recordings, spiccato] };

        for (const [type, colour] of families) {
            const { container, unmount } = renderHall({ bank, currentArticulation: type });
            const seat = container.querySelector(`[data-seat^="${ARTICULATION_ID_BY_TYPE[type]}:"]`)!;

            expect(seat.querySelector('path'), type).toHaveClass(
                'fill-(--part-color)',
                'forced-colors:fill-[Highlight]'
            );
            expect(seat.closest('[class*="--part-color"]'), type).toHaveClass(`[--part-color:var(${colour})]`);
            unmount();
        }
    });

    it('rests a block that is not chosen in the quiet tone of its family', () => {
        const { container } = renderHall({ currentArticulation: 'pizzicato' });
        const resting = container.querySelector('[data-seat^="0:"] path')!;

        expect(resting).toHaveClass(
            'fill-[color-mix(in_srgb,var(--part-color)_var(--levain-rest-mix),var(--color-screen))]',
            'forced-colors:fill-[CanvasText]'
        );
        expect(resting).not.toHaveClass('fill-(--part-color)');
    });

    it('shows a load error in place of the chosen articulation', () => {
        renderHall({ loadFailure: { of: 'live-bank', message: 'Sample load failed' } });

        expect(screen.getByRole('alert')).toHaveTextContent('Sample load failed');
        expect(screen.queryByText('2 of 3 recordings')).not.toBeInTheDocument();
    });

    it("keeps the chosen articulation and its count beside a render's load error", () => {
        renderHall({ loadFailure: { of: 'render', message: 'Export bank rejected' } });

        expect(screen.getByRole('img')).toHaveAccessibleDescription('Long 2 of 3 recordings');
        expect(screen.getByText('2 of 3 recordings')).toBeInTheDocument();
    });

    it("puts a render's load error under the hall, named as the render's and raising no alert", () => {
        renderHall({ loadFailure: { of: 'render', message: 'Export bank rejected' } });
        const notice = screen.getByText('Last render: Export bank rejected');

        expect(notice).not.toHaveClass('absolute');
        expect(notice).not.toHaveAttribute('style');
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it("still says there is no bank beside a render's load error", () => {
        renderHall({ bank: null, loadFailure: { of: 'render', message: 'Export bank rejected' } });

        expect(screen.getByText('No recordings loaded')).toBeInTheDocument();
        expect(screen.getByText('Last render: Export bank rejected')).toBeInTheDocument();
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

    it('chooses the articulation of a seat that is clicked', () => {
        const { container, onChooseArticulation } = renderHall();

        fireEvent.click(container.querySelector('[data-seat^="10:"] path')!);

        expect(onChooseArticulation).toHaveBeenCalledExactlyOnceWith('pizzicato');
    });

    it('neither invites nor takes a click on a block that is not offered', () => {
        const offered = ARTICULATIONS.filter((articulation) => articulation.type !== 'pizzicato');
        const { container, onChooseArticulation } = renderHall({ offered });
        const name = screen.getByText('Pizzicato');
        const seat = container.querySelector('[data-seat^="10:"] path')!;

        fireEvent.click(name);
        fireEvent.click(seat);

        expect(onChooseArticulation).not.toHaveBeenCalled();
        expect(seat.closest('.cursor-pointer')).toBeNull();
        expect(container.querySelector('[data-seat^="0:"]')!.closest('.cursor-pointer')).not.toBeNull();
    });

    it('describes the picture with the recordings that stand in for the chosen articulation', () => {
        renderHall({ currentArticulation: 'staccato' });

        expect(screen.getByRole('img')).toHaveAccessibleDescription('Staccato Plays the Long recordings');
    });

    it('points the picture at no description while a load error stands in its middle', () => {
        renderHall({ loadFailure: { of: 'live-bank', message: 'Sample load failed' } });

        expect(screen.getByRole('img')).not.toHaveAttribute('aria-describedby');
    });

    it('lays the seats icon and the readings in one row, where both keep their width and take a pointer', () => {
        renderHall();
        const about = screen.getByRole('button', { name: 'About the seats' }).parentElement!;
        const readings = screen.getByText('Samples ready');

        expect(readings.parentElement).toBe(about.parentElement);
        expect(about.parentElement).toHaveClass('flex', 'gap-3', 'pointer-events-none');
        expect(about).toHaveClass('shrink-0', 'pointer-events-auto');
        expect(readings).toHaveClass('shrink-0', 'pointer-events-auto');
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
