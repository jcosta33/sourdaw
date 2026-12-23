import { beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveClipsWithComping } from '#/modules/Arrangement/useCases';
import { createBufferSource, getCachedAudioBuffer, getCurrentTime } from '#/modules/AudioEngine/useCases';
import { MICRO_FADE_SECONDS } from '#/utils/clipFadeScheduleClamp';

import { defaultTransportState } from '../../../models/TransportState';
import { scheduleAudioClips } from '../scheduleAudioClips';

const trackStoreState: { value: { tracks: unknown[] } } = { value: { tracks: [] } };
const fadeGainEvents: Array<{ op: 'set' | 'linear'; gain: number; time: number }> = [];

vi.mock('#/modules/Arrangement/stores', () => ({
    gainEnvelopeStore: { value: null },
    trackStore: {
        get value() {
            return trackStoreState.value;
        },
    },
    getGainEnvelopeSeries: vi.fn(() => undefined),
}));

vi.mock('../../../stores/tempoMapStore', () => ({
    tempoMapStore: { value: { changes: [] } },
}));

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
                setValueAtTime: vi.fn((gain: number, time: number) => {
                    fadeGainEvents.push({ op: 'set', gain, time });
                }),
                linearRampToValueAtTime: vi.fn((gain: number, time: number) => {
                    fadeGainEvents.push({ op: 'linear', gain, time });
                }),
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
        read: () => ({
            isSessionActive: () => false,
            current: () => null,
        }),
    },
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

vi.mock('../scheduleFrozenTrack', () => ({
    scheduleFrozenTrack: vi.fn(() => false),
}));

function makeAudioTrack(clips: unknown[]) {
    return {
        id: 'track-1',
        kind: 'audio',
        muted: false,
        disabled: false,
        sends: [],
        freezeState: { status: 'unfrozen' },
        clips,
    };
}

function makeClip(overrides: Record<string, unknown> = {}) {
    return {
        id: 'clip-1',
        trackId: 'track-1',
        name: 'Clip',
        type: 'audio',
        startBeat: 0,
        endBeat: 2,
        regionStartBeat: 0,
        regionEndBeat: 2,
        audioBufferId: 'buf-1',
        audioOffsetBeats: 0,
        gain: 0.8,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        muted: false,
        locked: false,
        loopEnabled: false,
        ...overrides,
    };
}

describe('scheduleAudioClips skipMicroFade flags', () => {
    beforeEach(() => {
        fadeGainEvents.length = 0;
        vi.clearAllMocks();
        vi.mocked(getCurrentTime).mockReturnValue(0);
        vi.mocked(getCachedAudioBuffer).mockReturnValue({ duration: 2 } as AudioBuffer);
        vi.mocked(createBufferSource).mockImplementation(
            () =>
                ({
                    buffer: null,
                    playbackRate: { value: 1 },
                    connect: vi.fn(),
                    disconnect: vi.fn(),
                    start: vi.fn(),
                    stop: vi.fn(),
                    onended: null,
                }) as unknown as AudioBufferSourceNode
        );
    });

    it('suppresses head and tail 3 ms micro-fades when started at clip head with skipMicroFadeIn/Out', () => {
        const clip = makeClip({ skipMicroFadeIn: true, skipMicroFadeOut: true });
        trackStoreState.value = { tracks: [makeAudioTrack([clip])] };
        vi.mocked(resolveClipsWithComping).mockReturnValue([clip] as ReturnType<typeof resolveClipsWithComping>);

        scheduleAudioClips(0, 4, 0, new Set(), new Set(), [], { ...defaultTransportState, tempo: 120 }, 0);

        expect(fadeGainEvents).toEqual([{ op: 'set', gain: 0.8, time: 0 }]);
    });

    it('still applies 3 ms micro-fade-in when seeking mid-clip into a skipMicroFadeIn clip', () => {
        vi.mocked(getCurrentTime).mockReturnValue(0.25);
        const clip = makeClip({ skipMicroFadeIn: true, skipMicroFadeOut: true });
        trackStoreState.value = { tracks: [makeAudioTrack([clip])] };
        vi.mocked(resolveClipsWithComping).mockReturnValue([clip] as ReturnType<typeof resolveClipsWithComping>);

        scheduleAudioClips(0.5, 4, 0.5, new Set(), new Set(), [], { ...defaultTransportState, tempo: 120 }, 0);

        expect(fadeGainEvents).toEqual([
            { op: 'set', gain: 0, time: 0.25 },
            { op: 'linear', gain: 0.8, time: 0.25 + MICRO_FADE_SECONDS },
        ]);
    });

    it('still applies user fadeInBeats and fadeOutBeats when skipMicroFadeIn/Out are true', () => {
        const clip = makeClip({
            skipMicroFadeIn: true,
            skipMicroFadeOut: true,
            fadeInBeats: 0.5,
            fadeOutBeats: 0.5,
        });
        trackStoreState.value = { tracks: [makeAudioTrack([clip])] };
        vi.mocked(resolveClipsWithComping).mockReturnValue([clip] as ReturnType<typeof resolveClipsWithComping>);

        scheduleAudioClips(0, 4, 0, new Set(), new Set(), [], { ...defaultTransportState, tempo: 120 }, 0);

        expect(fadeGainEvents).toEqual([
            { op: 'set', gain: 0, time: 0 },
            { op: 'linear', gain: 0.8, time: 0.25 },
            { op: 'set', gain: 0.8, time: 0.75 },
            { op: 'linear', gain: 0, time: 1 },
        ]);
    });

    it('starts a partial fade-out piece at fadeOutStartGain * clipGain live without a 0 micro-fade-in', () => {
        const clip = makeClip({
            startBeat: 0,
            endBeat: 2,
            fadeInBeats: 0,
            fadeOutBeats: 2,
            fadeOutStartGain: 0.5,
        });
        trackStoreState.value = { tracks: [makeAudioTrack([clip])] };
        vi.mocked(resolveClipsWithComping).mockReturnValue([clip] as ReturnType<typeof resolveClipsWithComping>);

        scheduleAudioClips(0, 4, 0, new Set(), new Set(), [], { ...defaultTransportState, tempo: 120 }, 0);

        expect(fadeGainEvents).toEqual([
            { op: 'set', gain: 0.4, time: 0 },
            { op: 'linear', gain: 0, time: 1 },
        ]);
    });

    it('keeps the head micro-fade-in on iteration 0 of a looped clip carrying a partial fadeOut', () => {
        vi.mocked(getCachedAudioBuffer).mockReturnValue({ duration: 10 } as AudioBuffer);
        const clip = makeClip({
            startBeat: 0,
            endBeat: 8,
            regionStartBeat: 0,
            regionEndBeat: 8,
            loopEnabled: true,
            loopLength: 4,
            fadeInBeats: 0,
            fadeOutBeats: 4,
            fadeOutStartGain: 0.5,
        });
        trackStoreState.value = { tracks: [makeAudioTrack([clip])] };
        vi.mocked(resolveClipsWithComping).mockReturnValue([clip] as ReturnType<typeof resolveClipsWithComping>);

        scheduleAudioClips(0, 4, 0, new Set(), new Set(), [], { ...defaultTransportState, tempo: 120 }, 0);

        expect(fadeGainEvents).toEqual([
            { op: 'set', gain: 0, time: 0 },
            { op: 'linear', gain: 0.8, time: MICRO_FADE_SECONDS },
        ]);
    });

    it('keeps edge micro-fades live when a partial fade does not span the full clip', () => {
        vi.mocked(getCachedAudioBuffer).mockReturnValue({ duration: 10 } as AudioBuffer);
        const fadeOutClip = makeClip({
            startBeat: 0,
            endBeat: 8,
            regionStartBeat: 0,
            regionEndBeat: 8,
            fadeInBeats: 0,
            fadeOutBeats: 2,
            fadeOutStartGain: 0.5,
        });
        trackStoreState.value = { tracks: [makeAudioTrack([fadeOutClip])] };
        vi.mocked(resolveClipsWithComping).mockReturnValue([fadeOutClip] as ReturnType<typeof resolveClipsWithComping>);

        scheduleAudioClips(0, 8, 0, new Set(), new Set(), [], { ...defaultTransportState, tempo: 120 }, 0);

        expect(fadeGainEvents).toEqual([
            { op: 'set', gain: 0, time: 0 },
            { op: 'linear', gain: 0.4, time: MICRO_FADE_SECONDS },
            { op: 'set', gain: 0.4, time: 3 },
            { op: 'linear', gain: 0, time: 4 },
        ]);

        fadeGainEvents.length = 0;
        const fadeInClip = makeClip({
            id: 'clip-2',
            startBeat: 0,
            endBeat: 8,
            regionStartBeat: 0,
            regionEndBeat: 8,
            fadeInBeats: 2,
            fadeInEndGain: 0.5,
            fadeOutBeats: 0,
        });
        trackStoreState.value = { tracks: [makeAudioTrack([fadeInClip])] };
        vi.mocked(resolveClipsWithComping).mockReturnValue([fadeInClip] as ReturnType<typeof resolveClipsWithComping>);

        scheduleAudioClips(0, 8, 0, new Set(), new Set(), [], { ...defaultTransportState, tempo: 120 }, 0);

        expect(fadeGainEvents).toEqual([
            { op: 'set', gain: 0, time: 0 },
            { op: 'linear', gain: 0.4, time: 1 },
            { op: 'set', gain: 0.4, time: 4 - MICRO_FADE_SECONDS },
            { op: 'linear', gain: 0, time: 4 },
        ]);
    });
});
