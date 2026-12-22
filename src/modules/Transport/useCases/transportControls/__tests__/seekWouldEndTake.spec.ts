import { beforeEach, describe, expect, it } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';

import { recordingStartStore } from '../../../stores/recordingStartStore';
import { defaultTransportState, transportStore, type TransportState } from '../../../stores/transportStore';
import { seekWouldEndTake } from '../seekWouldEndTake';

const punchArmed = { punchInEnabled: true, punchInBeat: 4, punchOutBeat: 8 };

const audioTrack = (flags: { armed: boolean; frozen: boolean }) => ({
    ...createTrack({ id: 't1', name: 'Audio', kind: 'audio', withoutDefaultDevice: true }),
    ...flags,
});

const setTransport = (patch: Partial<TransportState>) => {
    transportStore.set({ ...defaultTransportState, ...patch });
};

const setTrack = (flags: { armed: boolean; frozen: boolean }) => {
    trackStore.set({ tracks: [audioTrack(flags)], selectedTrackId: null, ghostClips: [] });
};

describe('seekWouldEndTake', () => {
    beforeEach(() => {
        setTransport({});
        setTrack({ armed: true, frozen: false });
        recordingStartStore.set(false);
    });

    it('is false while the transport is idle', () => {
        expect(seekWouldEndTake()).toBe(false);
    });

    it('is false during plain playback', () => {
        setTransport({ isPlaying: true });

        expect(seekWouldEndTake()).toBe(false);
    });

    it('is true while recording', () => {
        setTransport({ isPlaying: true, isRecording: true });

        expect(seekWouldEndTake()).toBe(true);
    });

    it('is true while a recording start waits, before anything records', () => {
        recordingStartStore.set(true);

        expect(seekWouldEndTake()).toBe(true);
    });

    it('is true while playback rolls with automatic punch armed for a take target', () => {
        setTransport({ isPlaying: true, ...punchArmed });

        expect(seekWouldEndTake()).toBe(true);
    });

    it.each([
        { name: 'punch is armed but playback is stopped', patch: punchArmed, armed: true, frozen: false },
        { name: 'no track is armed', patch: { isPlaying: true, ...punchArmed }, armed: false, frozen: false },
        { name: 'the armed track is frozen', patch: { isPlaying: true, ...punchArmed }, armed: true, frozen: true },
        {
            name: 'the punch region is empty',
            patch: { isPlaying: true, ...punchArmed, punchOutBeat: 4 },
            armed: true,
            frozen: false,
        },
        {
            name: 'the punch region is inverted',
            patch: { isPlaying: true, punchInEnabled: true, punchInBeat: 8, punchOutBeat: 4 },
            armed: true,
            frozen: false,
        },
    ])('is false when $name', ({ patch, armed, frozen }) => {
        setTransport(patch);
        setTrack({ armed, frozen });

        expect(seekWouldEndTake()).toBe(false);
    });
});
