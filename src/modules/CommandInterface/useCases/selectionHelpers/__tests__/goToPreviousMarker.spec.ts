import { describe, it, expect, vi, beforeEach } from 'vitest';

import { defaultTransportState, setGestureClockSource, transportStore } from '#/modules/Transport/stores';

import { goToPreviousMarker } from '../goToPreviousMarker';

import type { getMarkerState } from '#/modules/Arrangement/useCases';
import type { seekPlayhead } from '#/modules/Transport/useCases';

const mocks = vi.hoisted(() => ({
    getMarkerState: vi.fn<typeof getMarkerState>(),
    seekPlayhead: vi.fn<typeof seekPlayhead>(),
}));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => {
    const mod = await importOriginal<typeof import('#/modules/Arrangement/useCases')>();
    return {
        ...mod,
        getMarkerState: mocks.getMarkerState,
    };
});

vi.mock('#/modules/Transport/useCases', async (importOriginal) => {
    const mod = await importOriginal<typeof import('#/modules/Transport/useCases')>();
    return {
        ...mod,
        seekPlayhead: mocks.seekPlayhead,
    };
});

const playheadAt = (playheadPosition: number): void => {
    transportStore.set({ ...defaultTransportState, playheadPosition });
};

describe('goToPreviousMarker', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        playheadAt(0);
    });

    it('does nothing when there are no markers', () => {
        mocks.getMarkerState.mockReturnValue(null);

        goToPreviousMarker();

        expect(mocks.seekPlayhead).not.toHaveBeenCalled();
    });

    it('does nothing when the marker list is empty', () => {
        mocks.getMarkerState.mockReturnValue({ markers: [], sections: [] });

        goToPreviousMarker();

        expect(mocks.seekPlayhead).not.toHaveBeenCalled();
    });

    it('seeks to the latest marker strictly before the playhead', () => {
        mocks.getMarkerState.mockReturnValue({
            markers: [
                { id: 'a', beat: 4, name: 'A', color: 'x' },
                { id: 'b', beat: 12, name: 'B', color: 'x' },
                { id: 'c', beat: 8, name: 'C', color: 'x' },
            ],
            sections: [],
        });
        playheadAt(10);

        goToPreviousMarker();

        expect(mocks.seekPlayhead).toHaveBeenCalledWith(8);
    });

    it('counts from where playback has reached, not from where it started', () => {
        mocks.getMarkerState.mockReturnValue({ markers: [marker(8), marker(16)], sections: [] });
        // The store keeps the beat playback started on; only the engine's cursor has moved.
        transportStore.set({ ...defaultTransportState, isPlaying: true, playheadPosition: 2 });
        setGestureClockSource({ getAudioTimeSeconds: () => 0, readNativeCursorBeats: () => 12 });

        goToPreviousMarker();

        expect(mocks.seekPlayhead).toHaveBeenCalledExactlyOnceWith(8);
    });

    const playingAt = (beat: number): void => {
        transportStore.set({ ...defaultTransportState, isPlaying: true, playheadPosition: 0 });
        setGestureClockSource({ getAudioTimeSeconds: () => 0, readNativeCursorBeats: () => beat });
    };

    it.each([
        { label: 'passes over a stop just played to the one before', beats: [8, 16], playhead: 17, sought: 8 },
        { label: 'takes a stop two beats behind', beats: [8, 16], playhead: 18, sought: 16 },
        { label: 'takes the only stop behind, however close', beats: [16, 32], playhead: 17, sought: 16 },
    ])('$label while playing', ({ beats, playhead, sought }) => {
        mocks.getMarkerState.mockReturnValue({ markers: beats.map(marker), sections: [] });
        playingAt(playhead);

        goToPreviousMarker();

        expect(mocks.seekPlayhead).toHaveBeenCalledExactlyOnceWith(sought);
    });

    it('takes the stop just behind a parked playhead', () => {
        mocks.getMarkerState.mockReturnValue({ markers: [marker(8), marker(16)], sections: [] });
        playheadAt(17);

        goToPreviousMarker();

        expect(mocks.seekPlayhead).toHaveBeenCalledExactlyOnceWith(16);
    });

    it('does not seek when every marker is at or after the playhead', () => {
        mocks.getMarkerState.mockReturnValue({
            markers: [
                { id: 'a', beat: 8, name: 'A', color: 'x' },
                { id: 'b', beat: 12, name: 'B', color: 'x' },
            ],
            sections: [],
        });
        playheadAt(4);

        goToPreviousMarker();

        expect(mocks.seekPlayhead).not.toHaveBeenCalled();
    });

    const section = (startBeat: number) => ({
        id: `s${startBeat}`,
        startBeat,
        endBeat: startBeat + 8,
        name: 'S',
        color: 'x',
    });
    const marker = (beat: number) => ({ id: `m${beat}`, beat, name: 'M', color: 'x' });

    it('stops at section starts where there are no markers', () => {
        mocks.getMarkerState.mockReturnValue({ markers: [], sections: [section(16), section(8)] });
        playheadAt(20);

        goToPreviousMarker();

        expect(mocks.seekPlayhead).toHaveBeenCalledExactlyOnceWith(16);
    });

    it('counts a marker and a section on one beat as one stop', () => {
        mocks.getMarkerState.mockReturnValue({ markers: [marker(16)], sections: [section(8), section(16)] });
        playheadAt(16);

        goToPreviousMarker();

        expect(mocks.seekPlayhead).toHaveBeenCalledExactlyOnceWith(8);
    });

    it('stops at a marker between two sections', () => {
        mocks.getMarkerState.mockReturnValue({ markers: [marker(12)], sections: [section(8), section(16)] });
        playheadAt(16);

        goToPreviousMarker();

        expect(mocks.seekPlayhead).toHaveBeenCalledExactlyOnceWith(12);
    });

    it('treats a missing transport snapshot as playhead 0', () => {
        mocks.getMarkerState.mockReturnValue({
            markers: [{ id: 'a', beat: 4, name: 'A', color: 'x' }],
            sections: [],
        });
        transportStore.set(null);

        goToPreviousMarker();

        expect(mocks.seekPlayhead).not.toHaveBeenCalled();
    });
});
