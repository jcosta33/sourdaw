import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { resetShortcutMappings, setShortcutMapping } from '#/modules/CommandInterface/useCases';

import { loopStationStore, type LoopSlot } from '../../../stores/loopStationStore';
import { triggerPad } from '../../../useCases/loopStation/triggerPad';
import { LoopStationPanel } from '../LoopStationPanel';

const mocks = vi.hoisted(() => ({ triggerSlot: vi.fn() }));

vi.mock('../../../useCases/loopStation/triggerSlot', () => ({ triggerSlot: mocks.triggerSlot }));
vi.mock('../../hooks/useLoopSoundPath', () => ({ useLoopSoundPath: () => null }));

const layer = { id: 'layer', layerIndex: 0, recordedAt: '', muted: false, volume: 1 };

function slotAt(trackId: string, row: number): LoopSlot {
    return {
        id: `${trackId}-row${row}`,
        trackId,
        row,
        column: 0,
        state: 'stopped',
        lengthBeats: 4,
        layers: [layer],
        loopCount: 0,
        volume: 1,
        quantize: true,
        fadeBeats: 0,
    };
}

const audioTrack = (index: number) => createTrack({ id: `t${index}`, name: `Track ${index}`, kind: 'audio' });
const nineTracks = () => Array.from({ length: 9 }, (_, index) => audioTrack(index + 1));

function showGrid(tracks: ReturnType<typeof createTrack>[], slots: LoopSlot[], armed = true): void {
    trackStore.set({ tracks, selectedTrackId: null });
    loopStationStore.set({
        slots,
        sceneCount: 8,
        activeScene: 0,
        armed,
        syncToTransport: true,
        fixedLoopLengthBars: 0,
    });
}

const disc = (row: number, trackName: string) =>
    screen.getByRole('button', { name: `Play slot ${row + 1} on ${trackName}` });

function letterAt(row: number, trackName: string): string | null {
    const cell = screen.getByRole('group', { name: `Slot ${row + 1} on ${trackName}` });
    return cell.querySelector('[data-pad-key]')?.textContent ?? null;
}

const panel = () => (
    <TooltipProvider>
        <LoopStationPanel />
    </TooltipProvider>
);

describe('LoopStationPanel pad keys', () => {
    beforeEach(() => {
        const tracks = nineTracks();
        showGrid(
            tracks,
            tracks.flatMap((track) => [slotAt(track.id, 0), slotAt(track.id, 1), slotAt(track.id, 4)])
        );
    });

    afterEach(() => {
        act(() => {
            resetShortcutMappings();
            showGrid([], [], false);
            trackStore.set(defaultTrackState);
        });
        vi.clearAllMocks();
    });

    it('writes each pad’s key at its cell and names it on the disc while the keys are armed', () => {
        render(panel());

        expect(letterAt(0, 'Track 1')).toBe('1');
        expect(letterAt(1, 'Track 2')).toBe('W');
        expect(letterAt(1, 'Track 8')).toBe('I');
        expect(disc(1, 'Track 2')).toHaveAttribute('aria-keyshortcuts', 'W');
    });

    it('shows no key once the keys are disarmed', () => {
        const view = render(panel());
        const tracks = nineTracks();

        act(() => showGrid(tracks, [slotAt('t1', 0)], false));

        expect(view.container.querySelector('[data-pad-key]')).toBeNull();
        expect(disc(0, 'Track 1')).not.toHaveAttribute('aria-keyshortcuts');
    });

    it('shows no key on a row or a column that no key reaches', () => {
        render(panel());

        expect(letterAt(4, 'Track 1')).toBeNull();
        expect(disc(4, 'Track 1')).not.toHaveAttribute('aria-keyshortcuts');
        expect(letterAt(0, 'Track 9')).toBeNull();
        expect(disc(0, 'Track 9')).not.toHaveAttribute('aria-keyshortcuts');
    });

    it('follows a key the user rebinds, and drops the letter of one the user gives away', () => {
        render(panel());

        act(() => setShortcutMapping('loopStation.pad.r0c0.play', 'p'));

        expect(letterAt(0, 'Track 1')).toBe('P');
        expect(disc(0, 'Track 1')).toHaveAttribute('aria-keyshortcuts', 'P');

        act(() => setShortcutMapping('transport.togglePlayback', 'p'));

        expect(letterAt(0, 'Track 1')).toBeNull();
    });

    it('draws each letter in the column its key plays, with a loop on a track that is not audio last', () => {
        const midi = createTrack({ id: 'midi', name: 'Synth', kind: 'midi' });
        showGrid([midi, audioTrack(1)], [slotAt('midi', 0), slotAt('t1', 0)]);
        render(panel());

        expect(letterAt(0, 'Track 1')).toBe('1');
        expect(letterAt(0, 'Synth')).toBe('2');
        triggerPad({ row: 0, column: 0, record: false });
        triggerPad({ row: 0, column: 1, record: false });

        expect(mocks.triggerSlot.mock.calls).toEqual([['t1-row0'], ['midi-row0']]);
    });
});
