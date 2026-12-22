import { beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveClipsWithComping } from '#/modules/Arrangement/useCases';
import { createBufferSource, getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';

import { defaultTransportState } from '../../../models/TransportState';
import { schedulerSession } from '../../playheadScheduler/schedulerSession';
import { disposeAudioClipScheduling } from '../disposeAudioClipScheduling';
import { scheduleAudioClips } from '../scheduleAudioClips';

const trackStoreState: { value: { tracks: unknown[] } } = { value: { tracks: [] } };
vi.mock('#/modules/Arrangement/stores', () => ({
    gainEnvelopeStore: { value: null },
    trackStore: {
        get value() {
            return trackStoreState.value;
        },
    },
    getGainEnvelopeSeries: vi.fn(() => undefined),
}));
vi.mock('../../../stores/tempoMapStore', () => ({ tempoMapStore: { value: { changes: [] } } }));
vi.mock('#/modules/AudioEngine/useCases', () => ({
    ensureTrackStrip: vi.fn(() => ({ gainNode: { connect: vi.fn() } })),
    getCurrentTime: vi.fn(() => 0),
    createBufferSource: vi.fn(),
    getCachedAudioBuffer: vi.fn(),
    getAudioContext: vi.fn(() => ({
        currentTime: 0,
        createGain: vi.fn(() => ({
            gain: {
                value: 1,
                cancelScheduledValues: vi.fn(),
                setValueAtTime: vi.fn(),
                linearRampToValueAtTime: vi.fn(),
                exponentialRampToValueAtTime: vi.fn(),
            },
            connect: vi.fn(),
            disconnect: vi.fn(),
        })),
    })),
    getCompensationDelay: vi.fn(() => 0),
}));
vi.mock('#/modules/Arrangement/useCases', () => ({
    resolveClipsWithComping: vi.fn(() => []),
    collaborationAssetTransfer: {
        read: () => ({ isSessionActive: () => false, current: () => null }),
    },
}));
vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));
vi.mock('../scheduleFrozenTrack', () => ({
    scheduleFrozenTrack: vi.fn(() => false),
}));

type StartFn = (when: number, offset: number, duration: number) => void;

describe('scheduleAudioClips across many loop passes', () => {
    const passNumbers = Array.from({ length: 24 }, (_, pass) => pass);

    beforeEach(() => {
        vi.clearAllMocks();
        schedulerSession.pendingSeam = null;
        schedulerSession.lastLoopSeamAudioTime = null;
        disposeAudioClipScheduling();
    });

    it.each([
        { length: '2/3', loopLengthBeats: 2 / 3, startBeat: 8 },
        { length: '2/3', loopLengthBeats: 2 / 3, startBeat: 0 },
        { length: '0.75', loopLengthBeats: 0.75, startBeat: 8 },
    ])('starts one source for every $length-beat pass, clip at beat $startBeat', ({ loopLengthBeats, startBeat }) => {
        const start = vi.fn<StartFn>();
        vi.mocked(createBufferSource).mockImplementation(
            () =>
                ({
                    buffer: null,
                    playbackRate: { value: 1 },
                    connect: vi.fn(),
                    start,
                    onended: null,
                }) as unknown as AudioBufferSourceNode
        );
        vi.mocked(getCachedAudioBuffer).mockReturnValue({ duration: 10 } as AudioBuffer);
        const endBeat = startBeat + passNumbers.length * loopLengthBeats;
        vi.mocked(resolveClipsWithComping).mockReturnValue([
            {
                id: 'clip-1',
                trackId: 'track-1',
                name: 'Clip 1',
                color: '',
                locked: false,
                type: 'audio',
                muted: false,
                audioBufferId: 'buf-1',
                regionStartBeat: startBeat,
                regionEndBeat: endBeat,
                sourceStartBeat: startBeat,
                startBeat,
                endBeat,
                stretchMode: 'off',
                stretchRatio: 1,
                loopEnabled: true,
                loopLength: loopLengthBeats,
                audioOffsetSeconds: 0.25,
                fadeInBeats: 0,
                fadeOutBeats: 0,
                gain: 1,
            },
        ]);
        trackStoreState.value = {
            tracks: [
                {
                    id: 'track-1',
                    kind: 'audio',
                    muted: false,
                    clips: [],
                    freezeState: { status: 'active', frozenBufferId: null },
                },
            ],
        };

        scheduleAudioClips(0, 32, 0, new Set(), new Set(), [], defaultTransportState);

        const passSeconds = (pass: number) => (startBeat + pass * loopLengthBeats) / 2;
        const starts = start.mock.calls;
        const audible = starts.filter(([, , duration]) => duration >= 1e-6);
        const silentPasses = passNumbers.filter(
            (pass) => !audible.some(([when]) => Math.abs(when - passSeconds(pass)) < 1e-9)
        );
        expect(silentPasses).toEqual([]);
        expect(starts.length - audible.length).toBe(0);
        expect(starts).toEqual(
            passNumbers.map((pass) => [
                expect.closeTo(passSeconds(pass), 9),
                expect.closeTo(0.25, 9),
                expect.closeTo(loopLengthBeats / 2, 9),
            ])
        );
    });
});
