import { beforeEach, describe, expect, it, vi } from 'vitest';

import { FREEZE_BAKE_VERSION } from '#/utils/frozenBufferTail';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { type Clip, type Track } from '../../../models/Track';
import { updateTrack } from '../../../repositories/track/updateTrack';
import { trackStore } from '../../../stores/trackStore';
import { createTrack } from '../../createTrack';
import { digestFreezePrintInput } from '../digestFreezePrintInput';
import { initStalenessDetection } from '../initStalenessDetection';
import { readLiveFreezePrintInput } from '../readLiveFreezePrintInput';

vi.mock('../../../repositories/track/updateTrack', () => ({
    updateTrack: vi.fn(),
}));

function kneadClip(pitchCenterCents: number): Clip {
    return ClipDummy.create({
        id: 'clip-1',
        trackId: 'track-1',
        startBeat: 0,
        endBeat: 4,
        kneadState: {
            blobs: [
                {
                    id: 'blob-1',
                    startTime: 0.5,
                    endTime: 1.5,
                    pitchCenterCents,
                    originalPitchCenterCents: 6000,
                    pitchCurveCents: [6000, pitchCenterCents],
                    voicedConfidence: 0.9,
                },
            ],
            retuneSpeedMs: 25,
            humanizePercent: 40,
            formantPreserve: true,
        },
    });
}

function trackWithKnead(pitchCenterCents: number): Track {
    return {
        ...createTrack({ id: 'track-1', name: 'Vocal', kind: 'audio', withoutDefaultDevice: true }),
        clips: [kneadClip(pitchCenterCents)],
        devices: [{ id: 'knead-1', name: 'Knead', type: 'knead', bypassed: false, parameterValues: {} }],
    };
}

function frozen(track: Track, sourceContentHash: string): Track {
    return {
        ...track,
        freezeState: {
            status: 'frozen',
            sourceContentHash,
            renderSettings: {
                sampleRate: 44_100,
                bitDepth: 32,
                channelCount: 2,
                tailLengthSeconds: 0,
                bakeVersion: FREEZE_BAKE_VERSION,
            },
        },
    };
}

describe('freeze staleness for a Knead pitch edit', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        trackStore.set({ tracks: [], selectedTrackId: null });
    });

    it('marks a frozen take stale when its clip carries a different pitch center', async () => {
        const initial = trackWithKnead(6000);
        trackStore.set({ tracks: [initial], selectedTrackId: null });
        const input = readLiveFreezePrintInput('track-1');
        if (!input) {
            throw new Error('Expected the fixture track to produce a freeze input');
        }
        const withHash = frozen(initial, digestFreezePrintInput(input));
        trackStore.set({ tracks: [withHash], selectedTrackId: null });

        const unsubscribe = initStalenessDetection();
        const edited = trackWithKnead(6600);
        trackStore.set({ tracks: [{ ...withHash, clips: edited.clips }], selectedTrackId: null });
        await vi.waitFor(() => expect(updateTrack).toHaveBeenCalled());

        const call = vi.mocked(updateTrack).mock.calls[0];
        if (!call) {
            throw new Error('Expected the Knead edit to mark the frozen track stale');
        }
        expect(call[0]).toBe('track-1');
        expect(call[1](trackStore.value!.tracks[0]!).freezeState.status).toBe('stale');
        unsubscribe();
    });
});
