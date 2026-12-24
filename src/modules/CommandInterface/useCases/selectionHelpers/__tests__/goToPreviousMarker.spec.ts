import { describe, it, expect, vi, beforeEach } from 'vitest';

import { goToPreviousMarker } from '../goToPreviousMarker';

import type { getMarkerState } from '#/modules/Arrangement/useCases';
import type { getTransportState, seekPlayhead } from '#/modules/Transport/useCases';

const mocks = vi.hoisted(() => ({
    getMarkerState: vi.fn<typeof getMarkerState>(),
    getTransportState: vi.fn<typeof getTransportState>(),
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
        getTransportState: mocks.getTransportState,
        seekPlayhead: mocks.seekPlayhead,
    };
});

describe('goToPreviousMarker', () => {
    beforeEach(() => {
        vi.clearAllMocks();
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
        mocks.getTransportState.mockReturnValue({ playheadPosition: 10 } as ReturnType<typeof getTransportState>);

        goToPreviousMarker();

        expect(mocks.seekPlayhead).toHaveBeenCalledWith(8);
    });

    it('does not seek when every marker is at or after the playhead', () => {
        mocks.getMarkerState.mockReturnValue({
            markers: [
                { id: 'a', beat: 8, name: 'A', color: 'x' },
                { id: 'b', beat: 12, name: 'B', color: 'x' },
            ],
            sections: [],
        });
        mocks.getTransportState.mockReturnValue({ playheadPosition: 4 } as ReturnType<typeof getTransportState>);

        goToPreviousMarker();

        expect(mocks.seekPlayhead).not.toHaveBeenCalled();
    });

    const playheadAt = (playheadPosition: number) =>
        mocks.getTransportState.mockReturnValue({ playheadPosition } as ReturnType<typeof getTransportState>);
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
        mocks.getTransportState.mockReturnValue(null);

        goToPreviousMarker();

        expect(mocks.seekPlayhead).not.toHaveBeenCalled();
    });
});
