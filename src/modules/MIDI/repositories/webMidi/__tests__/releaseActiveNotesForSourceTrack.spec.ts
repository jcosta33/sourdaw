import { afterEach, describe, expect, it, vi } from 'vitest';

import { createWebMidiNoteKey, type ActiveNoteData } from '../../../models/WebMidiTypes';
import { releaseActiveNotesForSourceTrack } from '../releaseActiveNotesForSourceTrack';
import { activeNotes } from '../state';

import type { ActiveNoteReleaseInput } from '../releaseActiveNoteVoice';

function held(overrides: Partial<ActiveNoteData> & { trackId: string; voiceId: number }): ActiveNoteData {
    return {
        startTime: 0,
        startBeat: 0,
        channel: 3,
        note: 60,
        instrumentTrackId: 'destination',
        ...overrides,
    };
}

function hold(key: { channel: number; note: number }, noteData: ActiveNoteData): void {
    activeNotes.set(createWebMidiNoteKey(key.channel, key.note), noteData);
}

afterEach(() => {
    activeNotes.clear();
});

describe('releaseActiveNotesForSourceTrack', () => {
    it('releases only the muted source Crumbs voice and keeps the other held source sounding', () => {
        const crumbsNoteOff = vi.fn();
        const sourceA = held({ trackId: 'source-a', channel: 3, voiceId: 101, crumbsDeviceId: 'crumbs' });
        const sourceB = held({ trackId: 'source-b', channel: 4, voiceId: 202, crumbsDeviceId: 'crumbs' });
        hold({ channel: 3, note: 60 }, sourceA);
        hold({ channel: 4, note: 60 }, sourceB);
        const input: ActiveNoteReleaseInput = {
            getTrackStrip: () => ({
                deviceNodes: [{ deviceId: 'crumbs', crumbsControls: { noteOff: crumbsNoteOff } }],
            }),
            releaseNativeNote: vi.fn(),
        };

        releaseActiveNotesForSourceTrack('source-a', input);

        expect(crumbsNoteOff).toHaveBeenCalledExactlyOnceWith(60, undefined, 3, 101);
        expect(activeNotes.get(createWebMidiNoteKey(3, 60))).toBe(sourceA);
        expect(activeNotes.get(createWebMidiNoteKey(4, 60))).toBe(sourceB);
    });

    it('releases only the muted source Toaster pad voice and keeps the other held source sounding', () => {
        const toasterNoteOff = vi.fn();
        const sourceA = held({
            trackId: 'source-a',
            channel: 3,
            voiceId: 101,
            toasterRoute: { deviceId: 'toaster', pad: 2 },
        });
        const sourceB = held({
            trackId: 'source-b',
            channel: 4,
            voiceId: 202,
            toasterRoute: { deviceId: 'toaster', pad: 2 },
        });
        hold({ channel: 3, note: 60 }, sourceA);
        hold({ channel: 4, note: 60 }, sourceB);
        const input: ActiveNoteReleaseInput = {
            getTrackStrip: () => ({
                deviceNodes: [{ deviceId: 'toaster', toasterControls: { noteOff: toasterNoteOff } }],
            }),
            releaseNativeNote: vi.fn(),
        };

        releaseActiveNotesForSourceTrack('source-a', input);

        expect(toasterNoteOff).toHaveBeenCalledExactlyOnceWith(2, undefined, 3, 101);
        expect(activeNotes.get(createWebMidiNoteKey(3, 60))).toBe(sourceA);
        expect(activeNotes.get(createWebMidiNoteKey(4, 60))).toBe(sourceB);
    });
});
