import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createWebMidiNoteKey } from '../../../models/WebMidiTypes';
import { releaseActiveNotesForSourceTrack } from '../releaseActiveNotesForSourceTrack';
import { activeNotes, channelToNote } from '../state';

describe('releaseActiveNotesForSourceTrack', () => {
    beforeEach(() => {
        activeNotes.clear();
        channelToNote.clear();
    });

    it('stops only the withheld source’s voices and keeps its held entry for recording', () => {
        const stop = vi.fn();
        const otherStop = vi.fn();
        const sourceKey = createWebMidiNoteKey(0, 60);
        const otherKey = createWebMidiNoteKey(1, 64);
        activeNotes.set(sourceKey, {
            channel: 0,
            note: 60,
            velocity: 100,
            trackId: 'source-track',
            instrumentTrackId: 'dest-track',
            startTime: 0,
            startBeat: 4,
            osc: { stop } as never,
        });
        activeNotes.set(otherKey, {
            channel: 1,
            note: 64,
            velocity: 90,
            trackId: 'other-source',
            instrumentTrackId: 'dest-track',
            startTime: 0,
            startBeat: 0,
            osc: { stop: otherStop } as never,
        });
        channelToNote.set(0, sourceKey);
        channelToNote.set(1, otherKey);

        releaseActiveNotesForSourceTrack('source-track', {
            getCurrentTime: () => 1,
            getTrackStrip: () => undefined,
            releaseNativeNote: () => {},
        });

        expect(stop).toHaveBeenCalledTimes(1);
        expect(otherStop).not.toHaveBeenCalled();
        expect(activeNotes.get(sourceKey)).toMatchObject({
            trackId: 'source-track',
            instrumentTrackId: 'dest-track',
            startBeat: 4,
            velocity: 100,
        });
        expect(activeNotes.get(sourceKey)?.osc).toBeUndefined();
        expect(channelToNote.get(0)).toBe(sourceKey);
        expect(activeNotes.has(otherKey)).toBe(true);
    });
});
