import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type Clip, type Track, defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { setClipLoop, trimClipEnd } from '#/modules/Arrangement/useCases';
import { createBufferSource, getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';

import { defaultTransportState } from '../../../models/TransportState';
import { schedulerSession } from '../../playheadScheduler/schedulerSession';
import { disposeAudioClipScheduling } from '../disposeAudioClipScheduling';
import { scheduleAudioClips } from '../scheduleAudioClips';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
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

type StartFn = (when: number, offset: number, duration: number) => void;

const TRIPLET_LENGTH = 4 / 3;

const CLIP: Clip = {
    id: 'clip-1',
    trackId: 'track-1',
    name: 'Riff',
    startBeat: 0,
    endBeat: TRIPLET_LENGTH,
    type: 'audio',
    audioBufferId: 'buffer-1',
    audioOffsetSeconds: 0.25,
    fadeInBeats: 0,
    fadeOutBeats: 0,
    gain: 1,
    color: '',
    locked: false,
    muted: false,
};

const TRACK: Track = {
    id: 'track-1',
    name: 'Vox',
    kind: 'audio',
    muted: false,
    soloed: false,
    armed: false,
    gain: 0.8,
    pan: 0,
    color: '',
    clips: [CLIP],
    devices: [],
    sends: [],
    midiFx: [],
    frozen: false,
    freezeState: { status: 'unfrozen' },
    parentId: null,
    collapsed: false,
    inputMonitoring: 'auto',
    hidden: false,
    disabled: false,
    height: 80,
    outputId: 'master',
    automationMode: 'read',
    groupId: null,
    soloSafe: false,
    notes: '',
    inputId: null,
    activeAlternativeId: 'alternative-1',
    alternatives: [{ id: 'alternative-1', name: 'Alternative 1', clips: [] }],
    vcaGroupId: null,
    midiOutputTrackId: null,
    followChordTrack: false,
};

describe('live scheduling of a looped clip dragged out', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        schedulerSession.pendingSeam = null;
        schedulerSession.lastLoopSeamAudioTime = null;
        disposeAudioClipScheduling();
        trackStore.set({ ...defaultTrackState, tracks: [structuredClone(TRACK)] });
    });

    afterEach(() => {
        trackStore.set(structuredClone(defaultTrackState));
    });

    it('starts one source for every repeat, the last cut at the clip end', () => {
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

        expect(setClipLoop('clip-1', true)).toBe(true);
        expect(trimClipEnd('clip-1', 4.5)).toBe(true);
        scheduleAudioClips(0, 8, 0, new Set(), new Set(), [], defaultTransportState);

        const passSeconds = TRIPLET_LENGTH / 2;
        const lastPassSeconds = (4.5 - 3 * TRIPLET_LENGTH) / 2;
        expect(start.mock.calls).toEqual(
            [0, 1, 2, 3].map((pass) => [
                expect.closeTo(pass * passSeconds, 9),
                expect.closeTo(0.25, 9),
                expect.closeTo(pass === 3 ? lastPassSeconds : passSeconds, 9),
            ])
        );
    });
});
