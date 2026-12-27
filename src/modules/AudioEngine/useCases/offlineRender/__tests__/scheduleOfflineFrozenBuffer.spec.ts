import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type TakeLaneStoreState, trackStore, type Track } from '#/modules/Arrangement/stores';
import { projectPpqEndpoints, resolveTempoAtBeat } from '#/modules/Transport/useCases';
import { MICRO_FADE_SECONDS } from '#/utils/clipFadeScheduleClamp';

import { renderTempoTimeline } from '../renderTempoTimeline';
import { scheduleOfflineFrozenBuffer } from '../scheduleOfflineFrozenBuffer';
import { type OfflineScheduleTally } from '../types';

type Clip = Track['clips'][number];

type FakeParam = {
    value: number;
    setValueAtTime: ReturnType<typeof vi.fn>;
    linearRampToValueAtTime: ReturnType<typeof vi.fn>;
};

type FakeSource = {
    buffer: AudioBuffer | null;
    connect: ReturnType<typeof vi.fn>;
    start: ReturnType<typeof vi.fn>;
};

type FakeGain = {
    gain: FakeParam;
    connect: ReturnType<typeof vi.fn>;
};

function makeParam(): FakeParam {
    return {
        value: 1,
        setValueAtTime: vi.fn(),
        linearRampToValueAtTime: vi.fn(),
    };
}

function makeOfflineCtx(sampleRate = 48_000): {
    ctx: OfflineAudioContext;
    destination: AudioNode;
    sources: FakeSource[];
    gains: FakeGain[];
} {
    const sources: FakeSource[] = [];
    const gains: FakeGain[] = [];
    const destination = { id: 'dest' } as unknown as AudioNode;
    const ctx = {
        sampleRate,
        createBufferSource: vi.fn(() => {
            const source: FakeSource = {
                buffer: null,
                connect: vi.fn(),
                start: vi.fn(),
            };
            sources.push(source);
            return source;
        }),
        createGain: vi.fn(() => {
            const gain: FakeGain = {
                gain: makeParam(),
                connect: vi.fn(),
            };
            gains.push(gain);
            return gain;
        }),
    } as unknown as OfflineAudioContext;
    return { ctx, destination, sources, gains };
}

function makeBuffer(durationSeconds: number, sampleRate = 48_000): AudioBuffer {
    return {
        duration: durationSeconds,
        sampleRate,
        length: Math.round(durationSeconds * sampleRate),
        numberOfChannels: 2,
    } as AudioBuffer;
}

function makeClip(overrides: Partial<Clip> = {}): Clip {
    return {
        id: 'clip-1',
        trackId: 'track-1',
        name: 'Clip',
        startBeat: 0,
        endBeat: 4,
        type: 'audio',
        audioBufferId: 'buf-1',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#fff',
        locked: false,
        muted: false,
        ...overrides,
    };
}

function makeTrack(overrides: Partial<Track> = {}): Track {
    return {
        id: 'track-1',
        name: 'Track 1',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#ff0000',
        clips: [],
        devices: [],
        sends: [],
        frozen: true,
        freezeState: { status: 'frozen', frozenBufferId: 'frozen-buf' },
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
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
        ...overrides,
    };
}

function makeTally(): OfflineScheduleTally {
    return {
        scheduledBuffers: [],
        scheduledInstrumentTracks: [],
        scheduledSendTargets: [],
        notes: [],
        printedLatencySeconds: 0,
    };
}

function makeFreezeRenderSettings(overrides: Partial<NonNullable<Track['freezeState']['renderSettings']>> = {}) {
    return {
        sampleRate: 48_000,
        bitDepth: 32,
        channelCount: 2,
        tailLengthSeconds: 2,
        ...overrides,
    };
}

describe('scheduleOfflineFrozenBuffer', () => {
    beforeEach(() => {
        trackStore.set({ tracks: [], selectedTrackId: null });
    });

    it('cuts a straddling clip at regionEnd + recorded printedLatencySeconds with a closing micro-fade', () => {
        const { ctx, destination, sources, gains } = makeOfflineCtx();
        const frozenBuffer = makeBuffer(10);
        const tally = makeTally();
        const printedLatencySeconds = 0.025;
        const track = makeTrack({
            clips: [makeClip({ startBeat: 1, endBeat: 8 })],
            freezeState: {
                status: 'frozen',
                frozenBufferId: 'frozen-buf',
                renderSettings: makeFreezeRenderSettings({ printedLatencySeconds }),
            },
        });

        // At 60 BPM: track starts at 1s, region is [0s, 4s].
        scheduleOfflineFrozenBuffer({
            offlineCtx: ctx,
            track,
            frozenBuffer,
            destinationNode: destination,
            regionStartSec: 0,
            regionEndSeconds: 4,
            defaultTempo: 60,
            changes: [],
            projectPpqEndpoints,
            tally,
            tallyStartSeconds: 0,
        });

        const expectedPlayDuration = 4 - 1 + printedLatencySeconds;
        const expectedCutEnd = 1 + expectedPlayDuration;

        expect(sources).toHaveLength(1);
        expect(sources[0]!.start).toHaveBeenCalledWith(1, 0, expectedPlayDuration);
        expect(gains).toHaveLength(1);
        const cutGain = gains[0]!;
        expect(sources[0]!.connect).toHaveBeenCalledWith(cutGain);
        expect(cutGain.connect).toHaveBeenCalledWith(destination);
        expect(cutGain.gain.setValueAtTime).toHaveBeenCalledWith(1, expectedCutEnd - MICRO_FADE_SECONDS);
        expect(cutGain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, expectedCutEnd);
        expect(tally.scheduledBuffers).toEqual([frozenBuffer]);
    });

    it('keeps the full decay tail uncut and skips cutGain when all audible clips end at or before regionEnd', () => {
        const { ctx, destination, sources, gains } = makeOfflineCtx();
        const frozenBuffer = makeBuffer(8);
        const tally = makeTally();
        const track = makeTrack({
            clips: [makeClip({ startBeat: 0, endBeat: 4 })],
        });

        scheduleOfflineFrozenBuffer({
            offlineCtx: ctx,
            track,
            frozenBuffer,
            destinationNode: destination,
            regionStartSec: 0,
            regionEndSeconds: 4,
            defaultTempo: 60,
            changes: [],
            projectPpqEndpoints,
            tally,
            tallyStartSeconds: 0,
        });

        expect(sources).toHaveLength(1);
        expect(sources[0]!.connect).toHaveBeenCalledWith(destination);
        expect(sources[0]!.start).toHaveBeenCalledWith(0, 0, 8);
        expect(gains).toHaveLength(0);
        expect(tally.scheduledBuffers).toEqual([frozenBuffer]);
    });

    it('cuts back-to-back clips at regionEnd + printedLatencySeconds so the post-region clip never plays', () => {
        const { ctx, destination, sources, gains } = makeOfflineCtx();
        const frozenBuffer = makeBuffer(10);
        const printedLatencySeconds = 0.01;
        const track = makeTrack({
            clips: [makeClip({ id: 'c1', startBeat: 0, endBeat: 4 }), makeClip({ id: 'c2', startBeat: 4, endBeat: 8 })],
            freezeState: {
                status: 'frozen',
                frozenBufferId: 'frozen-buf',
                renderSettings: makeFreezeRenderSettings({ printedLatencySeconds }),
            },
        });

        scheduleOfflineFrozenBuffer({
            offlineCtx: ctx,
            track,
            frozenBuffer,
            destinationNode: destination,
            regionStartSec: 0,
            regionEndSeconds: 4,
            defaultTempo: 60,
            changes: [],
            projectPpqEndpoints,
            tallyStartSeconds: 0,
        });

        expect(sources).toHaveLength(1);
        expect(sources[0]!.start).toHaveBeenCalledWith(0, 0, 4 + printedLatencySeconds);
        expect(gains).toHaveLength(1);
        expect(gains[0]!.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, 4 + printedLatencySeconds);
    });

    it('preserves decay past regionEnd until the earliest post-region clip starts plus printedLatencySeconds', () => {
        const { ctx, destination, sources, gains } = makeOfflineCtx();
        const frozenBuffer = makeBuffer(10);
        const printedLatencySeconds = 0.015;
        const track = makeTrack({
            clips: [makeClip({ id: 'c1', startBeat: 0, endBeat: 2 }), makeClip({ id: 'c2', startBeat: 6, endBeat: 8 })],
            freezeState: {
                status: 'frozen',
                frozenBufferId: 'frozen-buf',
                renderSettings: makeFreezeRenderSettings({ printedLatencySeconds }),
            },
        });

        scheduleOfflineFrozenBuffer({
            offlineCtx: ctx,
            track,
            frozenBuffer,
            destinationNode: destination,
            regionStartSec: 0,
            regionEndSeconds: 4,
            defaultTempo: 60,
            changes: [],
            projectPpqEndpoints,
            tallyStartSeconds: 0,
        });

        expect(sources).toHaveLength(1);
        expect(sources[0]!.start).toHaveBeenCalledWith(0, 0, 6 + printedLatencySeconds);
        expect(gains).toHaveLength(1);
        expect(gains[0]!.gain.setValueAtTime).toHaveBeenCalledWith(1, 6 + printedLatencySeconds - MICRO_FADE_SECONDS);
        expect(gains[0]!.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, 6 + printedLatencySeconds);
    });

    it('skips scheduling and leaves tally empty when all audible clips start at or after regionEnd', () => {
        const { ctx, destination, sources, gains } = makeOfflineCtx();
        const frozenBuffer = makeBuffer(10);
        const tally = makeTally();
        const track = makeTrack({
            clips: [makeClip({ startBeat: 4, endBeat: 8 })],
            freezeState: {
                status: 'frozen',
                frozenBufferId: 'frozen-buf',
                renderSettings: makeFreezeRenderSettings({ printedLatencySeconds: 0.25 }),
            },
        });

        scheduleOfflineFrozenBuffer({
            offlineCtx: ctx,
            track,
            frozenBuffer,
            destinationNode: destination,
            regionStartSec: 0,
            regionEndSeconds: 4,
            defaultTempo: 60,
            changes: [],
            projectPpqEndpoints,
            tally,
            tallyStartSeconds: 0,
        });

        expect(sources).toHaveLength(0);
        expect(gains).toHaveLength(0);
        expect(tally.scheduledBuffers).toEqual([]);
    });

    it('does not cut the decay tail for a muted clip after regionEnd', () => {
        const { ctx, destination, sources, gains } = makeOfflineCtx();
        const frozenBuffer = makeBuffer(10);
        const track = makeTrack({
            clips: [
                makeClip({ id: 'c1', startBeat: 0, endBeat: 4 }),
                makeClip({ id: 'c2', startBeat: 4, endBeat: 8, muted: true }),
            ],
        });

        scheduleOfflineFrozenBuffer({
            offlineCtx: ctx,
            track,
            frozenBuffer,
            destinationNode: destination,
            regionStartSec: 0,
            regionEndSeconds: 4,
            defaultTempo: 60,
            changes: [],
            projectPpqEndpoints,
            tallyStartSeconds: 0,
        });

        expect(sources).toHaveLength(1);
        expect(sources[0]!.connect).toHaveBeenCalledWith(destination);
        expect(sources[0]!.start).toHaveBeenCalledWith(0, 0, 10);
        expect(gains).toHaveLength(0);
    });

    it('plays the full remaining buffer uncut when regionEndSeconds is omitted', () => {
        const { ctx, destination, sources, gains } = makeOfflineCtx();
        const frozenBuffer = makeBuffer(10);
        const track = makeTrack({
            clips: [makeClip({ startBeat: 0, endBeat: 8 })],
        });

        scheduleOfflineFrozenBuffer({
            offlineCtx: ctx,
            track,
            frozenBuffer,
            destinationNode: destination,
            regionStartSec: 0,
            defaultTempo: 60,
            changes: [],
            projectPpqEndpoints,
            tallyStartSeconds: 0,
        });

        expect(sources).toHaveLength(1);
        expect(sources[0]!.connect).toHaveBeenCalledWith(destination);
        expect(sources[0]!.start).toHaveBeenCalledWith(0, 0, 10);
        expect(gains).toHaveLength(0);
    });

    it('falls back to frame-quantized getFrozenTrackPrintedLatency for legacy freezes without printedLatencySeconds', () => {
        const sampleRate = 48_000;
        const { ctx, destination, sources } = makeOfflineCtx(sampleRate);
        const frozenBuffer = makeBuffer(10, sampleRate);
        const deviceLatencyMs = 12.345;
        const expectedLatency = Math.round((deviceLatencyMs / 1000) * sampleRate) / sampleRate;
        const track = makeTrack({
            clips: [makeClip({ startBeat: 0, endBeat: 8 })],
            devices: [
                {
                    id: 'dev-1',
                    name: 'Grinder',
                    type: 'grinder',
                    bypassed: false,
                    parameterValues: {},
                },
            ],
            freezeState: {
                status: 'frozen',
                frozenBufferId: 'frozen-buf',
                renderSettings: makeFreezeRenderSettings({ sampleRate }),
            },
        });

        scheduleOfflineFrozenBuffer({
            offlineCtx: ctx,
            track,
            frozenBuffer,
            destinationNode: destination,
            regionStartSec: 0,
            regionEndSeconds: 4,
            defaultTempo: 60,
            changes: [],
            projectPpqEndpoints,
            compensationInput: {
                tracks: [track],
                routes: [],
                deviceLatencyMs: new Map([['dev-1', deviceLatencyMs]]),
            },
            tallyStartSeconds: 0,
        });

        expect(sources).toHaveLength(1);
        expect(sources[0]!.start).toHaveBeenCalledWith(0, 0, 4 + expectedLatency);
    });

    it('integrates tempo map changes inside the region when locating the cut point', () => {
        const { ctx, destination, sources } = makeOfflineCtx();
        const frozenBuffer = makeBuffer(10);
        const printedLatencySeconds = 0.02;
        const track = makeTrack({
            clips: [makeClip({ id: 'c1', startBeat: 0, endBeat: 2 }), makeClip({ id: 'c2', startBeat: 4, endBeat: 8 })],
            freezeState: {
                status: 'frozen',
                frozenBufferId: 'frozen-buf',
                renderSettings: makeFreezeRenderSettings({ printedLatencySeconds }),
            },
        });

        // Beats 0..2 at 60 BPM = 2s; beats 2..4 at 120 BPM = 1s; so beat 4 is at 3.0s.
        // TempoMap assigns sortedChanges[0] before its beat, so beat 0 carries the initial anchor.
        const changes = [
            { id: 'tempo-0', beat: 0, tempo: 60, curve: 'instant' as const },
            { id: 'tempo-1', beat: 2, tempo: 120, curve: 'instant' as const },
        ];
        scheduleOfflineFrozenBuffer({
            offlineCtx: ctx,
            track,
            frozenBuffer,
            destinationNode: destination,
            regionStartSec: 0,
            regionEndSeconds: 2.5,
            defaultTempo: 60,
            changes,
            projectPpqEndpoints,
            tallyStartSeconds: 0,
        });

        expect(sources).toHaveLength(1);
        expect(sources[0]!.start).toHaveBeenCalledWith(0, 0, 3 + printedLatencySeconds);
    });

    it('offsets into the buffer for non-zero regionStartSec and applies warmupDelaySeconds to fade timing', () => {
        const { ctx, destination, sources, gains } = makeOfflineCtx();
        const frozenBuffer = makeBuffer(10);
        const printedLatencySeconds = 0.02;
        const warmupDelaySeconds = 0.1;
        const track = makeTrack({
            clips: [makeClip({ startBeat: 1, endBeat: 10 })],
            freezeState: {
                status: 'frozen',
                frozenBufferId: 'frozen-buf',
                renderSettings: makeFreezeRenderSettings({ printedLatencySeconds }),
            },
        });

        // Track starts at 1s, region starts at 3s (bufferOffset = 2s), regionEndSeconds = 4s
        // -> regionEndTimelineSec = 7s, cutBufferSec = 7 - 1 + 0.02 = 6.02s, playDuration = 4.02s.
        scheduleOfflineFrozenBuffer({
            offlineCtx: ctx,
            track,
            frozenBuffer,
            destinationNode: destination,
            regionStartSec: 3,
            regionEndSeconds: 4,
            defaultTempo: 60,
            changes: [],
            projectPpqEndpoints,
            warmupDelaySeconds,
            tallyStartSeconds: 0,
        });

        const expectedPlayDuration = 4.02;
        const expectedCutEnd = warmupDelaySeconds + expectedPlayDuration;

        expect(sources).toHaveLength(1);
        expect(sources[0]!.start).toHaveBeenCalledWith(warmupDelaySeconds, 2, expectedPlayDuration);
        expect(gains).toHaveLength(1);
        expect(gains[0]!.gain.setValueAtTime).toHaveBeenCalledWith(1, expectedCutEnd - MICRO_FADE_SECONDS);
        expect(gains[0]!.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, expectedCutEnd);
    });

    it('plays uncut without cutGain when the buffer already ends before cutBufferSec', () => {
        const { ctx, destination, sources, gains } = makeOfflineCtx();
        const frozenBuffer = makeBuffer(4.01);
        const track = makeTrack({
            clips: [makeClip({ startBeat: 0, endBeat: 8 })],
            freezeState: {
                status: 'frozen',
                frozenBufferId: 'frozen-buf',
                renderSettings: makeFreezeRenderSettings({ printedLatencySeconds: 0.05 }),
            },
        });

        // cutBufferSec = 4.05 > frozenBuffer.duration (4.01).
        scheduleOfflineFrozenBuffer({
            offlineCtx: ctx,
            track,
            frozenBuffer,
            destinationNode: destination,
            regionStartSec: 0,
            regionEndSeconds: 4,
            defaultTempo: 60,
            changes: [],
            projectPpqEndpoints,
            tallyStartSeconds: 0,
        });

        expect(sources).toHaveLength(1);
        expect(sources[0]!.connect).toHaveBeenCalledWith(destination);
        expect(sources[0]!.start).toHaveBeenCalledWith(0, 0, 4.01);
        expect(gains).toHaveLength(0);
    });

    it('cuts a frozen Toaster parent track when an audible child track has a clip past regionEnd', () => {
        const { ctx, destination, sources, gains } = makeOfflineCtx();
        const frozenBuffer = makeBuffer(10);
        const printedLatencySeconds = 0.02;
        const parent = makeTrack({
            id: 'toaster-parent',
            clips: [makeClip({ id: 'parent-clip', trackId: 'toaster-parent', startBeat: 0, endBeat: 2 })],
            devices: [
                {
                    id: 'toaster-1',
                    name: 'Toaster',
                    type: 'toaster',
                    bypassed: false,
                    parameterValues: {},
                },
            ],
            freezeState: {
                status: 'frozen',
                frozenBufferId: 'frozen-buf',
                renderSettings: makeFreezeRenderSettings({ printedLatencySeconds }),
            },
        });
        const child = makeTrack({
            id: 'toaster-child',
            parentId: 'toaster-parent',
            frozen: false,
            freezeState: { status: 'unfrozen' },
            clips: [makeClip({ id: 'child-clip', trackId: 'toaster-child', startBeat: 2, endBeat: 8 })],
        });

        scheduleOfflineFrozenBuffer({
            offlineCtx: ctx,
            track: parent,
            frozenBuffer,
            destinationNode: destination,
            regionStartSec: 0,
            regionEndSeconds: 4,
            defaultTempo: 60,
            changes: [],
            projectPpqEndpoints,
            allTracks: [parent, child],
            tallyStartSeconds: 0,
        });

        expect(sources).toHaveLength(1);
        expect(sources[0]!.start).toHaveBeenCalledWith(0, 0, 4 + printedLatencySeconds);
        expect(gains).toHaveLength(1);
        expect(gains[0]!.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, 4 + printedLatencySeconds);
    });

    it('still cuts a frozen Toaster parent for a muted child track because freeze renders honorMuted: false', () => {
        const { ctx, destination, sources, gains } = makeOfflineCtx();
        const frozenBuffer = makeBuffer(10);
        const printedLatencySeconds = 0.02;
        const parent = makeTrack({
            id: 'toaster-parent',
            clips: [makeClip({ id: 'parent-clip', trackId: 'toaster-parent', startBeat: 0, endBeat: 2 })],
            devices: [{ id: 'toaster-1', name: 'Toaster', type: 'toaster', bypassed: false, parameterValues: {} }],
            freezeState: {
                status: 'frozen',
                frozenBufferId: 'frozen-buf',
                renderSettings: makeFreezeRenderSettings({ printedLatencySeconds }),
            },
        });
        const mutedChild = makeTrack({
            id: 'toaster-muted-child',
            parentId: 'toaster-parent',
            muted: true,
            frozen: false,
            freezeState: { status: 'unfrozen' },
            clips: [makeClip({ id: 'child-clip', trackId: 'toaster-muted-child', startBeat: 2, endBeat: 8 })],
        });

        scheduleOfflineFrozenBuffer({
            offlineCtx: ctx,
            track: parent,
            frozenBuffer,
            destinationNode: destination,
            regionStartSec: 0,
            regionEndSeconds: 4,
            defaultTempo: 60,
            changes: [],
            projectPpqEndpoints,
            allTracks: [parent, mutedChild],
            tallyStartSeconds: 0,
        });

        expect(sources).toHaveLength(1);
        expect(sources[0]!.start).toHaveBeenCalledWith(0, 0, 4 + printedLatencySeconds);
        expect(gains).toHaveLength(1);
        expect(gains[0]!.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, 4 + printedLatencySeconds);
    });

    it('ignores unrelated tracks, disabled children, and muted child clips on a frozen Toaster parent', () => {
        const { ctx, destination, sources, gains } = makeOfflineCtx();
        const frozenBuffer = makeBuffer(10);
        const parent = makeTrack({
            id: 'toaster-parent',
            clips: [makeClip({ id: 'parent-clip', trackId: 'toaster-parent', startBeat: 0, endBeat: 2 })],
            devices: [{ id: 'toaster-1', name: 'Toaster', type: 'toaster', bypassed: false, parameterValues: {} }],
            freezeState: {
                status: 'frozen',
                frozenBufferId: 'frozen-buf',
                renderSettings: makeFreezeRenderSettings({ printedLatencySeconds: 0.02 }),
            },
        });
        const unrelated = makeTrack({
            id: 'other-track',
            parentId: null,
            frozen: false,
            freezeState: { status: 'unfrozen' },
            clips: [makeClip({ id: 'other-clip', trackId: 'other-track', startBeat: 2, endBeat: 8 })],
        });
        const disabledChild = makeTrack({
            id: 'disabled-child',
            parentId: 'toaster-parent',
            disabled: true,
            frozen: false,
            freezeState: { status: 'unfrozen' },
            clips: [makeClip({ id: 'disabled-clip', trackId: 'disabled-child', startBeat: 2, endBeat: 8 })],
        });
        const mutedClipChild = makeTrack({
            id: 'muted-clip-child',
            parentId: 'toaster-parent',
            frozen: false,
            freezeState: { status: 'unfrozen' },
            clips: [
                makeClip({
                    id: 'muted-child-clip',
                    trackId: 'muted-clip-child',
                    startBeat: 2,
                    endBeat: 8,
                    muted: true,
                }),
            ],
        });

        scheduleOfflineFrozenBuffer({
            offlineCtx: ctx,
            track: parent,
            frozenBuffer,
            destinationNode: destination,
            regionStartSec: 0,
            regionEndSeconds: 4,
            defaultTempo: 60,
            changes: [],
            projectPpqEndpoints,
            allTracks: [parent, unrelated, disabledChild, mutedClipChild],
            tallyStartSeconds: 0,
        });

        expect(sources).toHaveLength(1);
        expect(sources[0]!.connect).toHaveBeenCalledWith(destination);
        expect(sources[0]!.start).toHaveBeenCalledWith(0, 0, 10);
        expect(gains).toHaveLength(0);
    });

    it('preserves full decay tail when comping leaves a silent hole past regionEnd', () => {
        const { ctx, destination, sources, gains } = makeOfflineCtx();
        const frozenBuffer = makeBuffer(10);
        const track = makeTrack({
            clips: [makeClip({ id: 'c1', startBeat: 0, endBeat: 8 })],
            freezeState: {
                status: 'frozen',
                frozenBufferId: 'frozen-buf',
                renderSettings: makeFreezeRenderSettings({ printedLatencySeconds: 0.02 }),
            },
        });
        const takeLanes: TakeLaneStoreState = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: track.id,
                    takes: [],
                    activeCompRegions: [{ startBeat: 4, endBeat: 8, takeId: 'missing-take' }],
                },
            ],
        };
        const tempoTimeline = renderTempoTimeline(
            (beat) =>
                projectPpqEndpoints({
                    startPpq: beat,
                    endPpq: beat,
                    defaultTempo: 60,
                    sampleRate: ctx.sampleRate,
                    changes: [],
                }).startSeconds,
            (beat) => resolveTempoAtBeat({ changes: [], beat, defaultTempo: 60 })
        );

        scheduleOfflineFrozenBuffer({
            offlineCtx: ctx,
            track,
            frozenBuffer,
            destinationNode: destination,
            regionStartSec: 0,
            regionEndSeconds: 4,
            defaultTempo: 60,
            changes: [],
            projectPpqEndpoints,
            takeLanes,
            tempoTimeline,
            tallyStartSeconds: 0,
        });

        expect(sources).toHaveLength(1);
        expect(sources[0]!.connect).toHaveBeenCalledWith(destination);
        expect(sources[0]!.start).toHaveBeenCalledWith(0, 0, 10);
        expect(gains).toHaveLength(0);
    });

    it('ignores zero-length clips inside the region when deciding whether to schedule', () => {
        const { ctx, destination, sources, gains } = makeOfflineCtx();
        const frozenBuffer = makeBuffer(10);
        const track = makeTrack({
            clips: [
                makeClip({ id: 'zero', startBeat: 1, endBeat: 1 }),
                makeClip({ id: 'post', startBeat: 4, endBeat: 8 }),
            ],
            freezeState: {
                status: 'frozen',
                frozenBufferId: 'frozen-buf',
                renderSettings: makeFreezeRenderSettings({ printedLatencySeconds: 0.02 }),
            },
        });

        scheduleOfflineFrozenBuffer({
            offlineCtx: ctx,
            track,
            frozenBuffer,
            destinationNode: destination,
            regionStartSec: 0,
            regionEndSeconds: 4,
            defaultTempo: 60,
            changes: [],
            projectPpqEndpoints,
            tallyStartSeconds: 0,
        });

        expect(sources).toHaveLength(0);
        expect(gains).toHaveLength(0);
    });

    it('skips when all clips are muted, but leaves empty-clip frozen stubs uncut', () => {
        const mutedRun = makeOfflineCtx();
        const frozenBuffer = makeBuffer(6);
        scheduleOfflineFrozenBuffer({
            offlineCtx: mutedRun.ctx,
            track: makeTrack({
                clips: [makeClip({ id: 'm1', startBeat: 0, endBeat: 4, muted: true })],
            }),
            frozenBuffer,
            destinationNode: mutedRun.destination,
            regionStartSec: 0,
            regionEndSeconds: 4,
            defaultTempo: 60,
            changes: [],
            projectPpqEndpoints,
            tallyStartSeconds: 0,
        });
        expect(mutedRun.sources).toHaveLength(0);
        expect(mutedRun.gains).toHaveLength(0);

        const emptyRun = makeOfflineCtx();
        scheduleOfflineFrozenBuffer({
            offlineCtx: emptyRun.ctx,
            track: makeTrack({ clips: [] }),
            frozenBuffer,
            destinationNode: emptyRun.destination,
            regionStartSec: 0,
            regionEndSeconds: 4,
            defaultTempo: 60,
            changes: [],
            projectPpqEndpoints,
            tallyStartSeconds: 0,
        });
        expect(emptyRun.sources).toHaveLength(1);
        expect(emptyRun.sources[0]!.connect).toHaveBeenCalledWith(emptyRun.destination);
        expect(emptyRun.sources[0]!.start).toHaveBeenCalledWith(0, 0, 6);
        expect(emptyRun.gains).toHaveLength(0);
    });

    it('honors explicit printedLatencySeconds: 0 and falls back on negative printedLatencySeconds', () => {
        const sampleRate = 48_000;
        const deviceLatencyMs = 20;
        const expectedFallback = Math.round((deviceLatencyMs / 1000) * sampleRate) / sampleRate;
        const device = { id: 'dev-1', name: 'Grinder', type: 'grinder', bypassed: false, parameterValues: {} };

        const zeroRun = makeOfflineCtx(sampleRate);
        const zeroTrack = makeTrack({
            clips: [makeClip({ startBeat: 0, endBeat: 8 })],
            devices: [device],
            freezeState: {
                status: 'frozen',
                frozenBufferId: 'frozen-buf',
                renderSettings: makeFreezeRenderSettings({ sampleRate, printedLatencySeconds: 0 }),
            },
        });
        scheduleOfflineFrozenBuffer({
            offlineCtx: zeroRun.ctx,
            track: zeroTrack,
            frozenBuffer: makeBuffer(10, sampleRate),
            destinationNode: zeroRun.destination,
            regionStartSec: 0,
            regionEndSeconds: 4,
            defaultTempo: 60,
            changes: [],
            projectPpqEndpoints,
            compensationInput: {
                tracks: [zeroTrack],
                routes: [],
                deviceLatencyMs: new Map([['dev-1', deviceLatencyMs]]),
            },
            tallyStartSeconds: 0,
        });
        expect(zeroRun.sources[0]!.start).toHaveBeenCalledWith(0, 0, 4);

        const negativeRun = makeOfflineCtx(sampleRate);
        const negativeTrack = makeTrack({
            clips: [makeClip({ startBeat: 0, endBeat: 8 })],
            devices: [device],
            freezeState: {
                status: 'frozen',
                frozenBufferId: 'frozen-buf',
                renderSettings: makeFreezeRenderSettings({ sampleRate, printedLatencySeconds: -0.05 }),
            },
        });
        scheduleOfflineFrozenBuffer({
            offlineCtx: negativeRun.ctx,
            track: negativeTrack,
            frozenBuffer: makeBuffer(10, sampleRate),
            destinationNode: negativeRun.destination,
            regionStartSec: 0,
            regionEndSeconds: 4,
            defaultTempo: 60,
            changes: [],
            projectPpqEndpoints,
            compensationInput: {
                tracks: [negativeTrack],
                routes: [],
                deviceLatencyMs: new Map([['dev-1', deviceLatencyMs]]),
            },
            tallyStartSeconds: 0,
        });
        expect(negativeRun.sources[0]!.start).toHaveBeenCalledWith(0, 0, 4 + expectedFallback);
    });

    it('clamps closing fade start to when when playDuration is shorter than MICRO_FADE_SECONDS', () => {
        const { ctx, destination, sources, gains } = makeOfflineCtx();
        const frozenBuffer = makeBuffer(10);
        const warmupDelaySeconds = 0.05;
        const playDuration = 0.001;
        const track = makeTrack({
            clips: [makeClip({ startBeat: 0, endBeat: 8 })],
            freezeState: {
                status: 'frozen',
                frozenBufferId: 'frozen-buf',
                renderSettings: makeFreezeRenderSettings({ printedLatencySeconds: 0 }),
            },
        });

        // regionStartSec 3.999 -> bufferOffset 3.999, regionEndSeconds 0.001 -> cutBufferSec 4.0, playDuration 0.001.
        scheduleOfflineFrozenBuffer({
            offlineCtx: ctx,
            track,
            frozenBuffer,
            destinationNode: destination,
            regionStartSec: 3.999,
            regionEndSeconds: playDuration,
            defaultTempo: 60,
            changes: [],
            projectPpqEndpoints,
            warmupDelaySeconds,
            tallyStartSeconds: 0,
        });

        expect(sources).toHaveLength(1);
        expect(sources[0]!.start).toHaveBeenCalledWith(warmupDelaySeconds, 3.999, expect.closeTo(playDuration, 10));
        expect(gains).toHaveLength(1);
        expect(gains[0]!.gain.setValueAtTime).toHaveBeenCalledWith(1, warmupDelaySeconds);
        expect(gains[0]!.gain.linearRampToValueAtTime).toHaveBeenCalledWith(
            0,
            expect.closeTo(warmupDelaySeconds + playDuration, 10)
        );
    });

    it('leaves tally.scheduledBuffers empty when cutEndSec does not exceed tallyStartSeconds', () => {
        const { ctx, destination, sources } = makeOfflineCtx();
        const frozenBuffer = makeBuffer(10);
        const tally = makeTally();
        const track = makeTrack({
            clips: [makeClip({ startBeat: 0, endBeat: 8 })],
            freezeState: {
                status: 'frozen',
                frozenBufferId: 'frozen-buf',
                renderSettings: makeFreezeRenderSettings({ printedLatencySeconds: 0 }),
            },
        });

        scheduleOfflineFrozenBuffer({
            offlineCtx: ctx,
            track,
            frozenBuffer,
            destinationNode: destination,
            regionStartSec: 0,
            regionEndSeconds: 4,
            defaultTempo: 60,
            changes: [],
            projectPpqEndpoints,
            tally,
            tallyStartSeconds: 4,
        });

        expect(sources).toHaveLength(1);
        expect(tally.scheduledBuffers).toEqual([]);
    });
});
