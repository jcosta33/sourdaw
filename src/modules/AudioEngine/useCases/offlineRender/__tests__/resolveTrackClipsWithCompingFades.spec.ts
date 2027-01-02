import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type Clip, takeLaneStore, type TakeLaneStoreState, type Track } from '#/modules/Arrangement/stores';
import { resolveClipsWithComping } from '#/modules/Arrangement/useCases';
import { tempoMapStore } from '#/modules/Transport/stores';
import { PARTIAL_FADE_ENDPOINT_KEYS } from '#/utils/clipFadeEnvelope';
import { MICRO_FADE_SECONDS } from '#/utils/clipFadeScheduleClamp';

import { type NativeGraphTransport } from '../../../repositories/nativeGraph/nativeGraphTransport';
import { type NativeGraphAvailability } from '../../../repositories/nativeGraph/probeNativeGraphTransport';
import { buildNativeTrackClipCommands } from '../buildNativeTrackClipCommands';
import { projectNativeClipFade } from '../projectNativeClipFade';
import { projectOfflineAudioClipPlaybacks } from '../projectOfflineAudioClipPlaybacks';
import { resolveTrackClipsWithComping } from '../resolveTrackClipsWithComping';
import { scheduleOfflineClipSource } from '../scheduleOfflineClipSource';
import { selectOfflineRenderEngine } from '../selectOfflineRenderEngine';

const TRACK_ID = 't1';

function makeAudioClip(overrides: Partial<Clip> = {}): Clip {
    return {
        id: 'clip-1',
        trackId: TRACK_ID,
        name: 'Audio',
        startBeat: 0,
        endBeat: 32,
        type: 'audio',
        audioBufferId: 'buf-1',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#000',
        locked: false,
        muted: false,
        ...overrides,
    };
}

function makeTrack(clips: Clip[]): Track {
    return {
        id: TRACK_ID,
        name: 'Track 1',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#ff0000',
        clips,
        devices: [],
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'hw_out',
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
    };
}

function expectNoPartialKeys(clip: Partial<Record<string, unknown>>, allowed: readonly string[] = []): void {
    const presentDisallowed = PARTIAL_FADE_ENDPOINT_KEYS.filter(
        (key) => !allowed.includes(key) && Object.hasOwn(clip, key)
    );
    expect(presentDisallowed).toEqual([]);
}

function recordGainCalls() {
    const calls: Array<{ node: number; op: 'set' | 'linear'; gain: number; time: number }> = [];
    let nextNode = 0;
    const context = {
        createBufferSource: () => ({
            buffer: null,
            playbackRate: { value: 1 },
            connect: vi.fn(),
            start: vi.fn(),
        }),
        createGain: () => {
            const node = nextNode++;
            return {
                gain: {
                    value: 1,
                    setValueAtTime: vi.fn((gain: number, time: number) => {
                        calls.push({ node, op: 'set', gain, time });
                    }),
                    linearRampToValueAtTime: vi.fn((gain: number, time: number) => {
                        calls.push({ node, op: 'linear', gain, time });
                    }),
                },
                connect: vi.fn(),
            };
        },
    } as unknown as BaseAudioContext;
    return { context, calls, destinationNode: {} as AudioNode };
}

function buildThreePieceCompState(clipId: string): TakeLaneStoreState {
    return {
        lanes: [
            {
                id: 'lane-1',
                trackId: TRACK_ID,
                takes: [
                    { id: 'take-1', clipId, name: 'Take 1', startBeat: 0, endBeat: 32, selected: false },
                    {
                        id: 'take-2',
                        clipId,
                        name: 'Take 2',
                        startBeat: 0,
                        endBeat: 32,
                        selected: false,
                        sourceOffsetBeats: 32,
                    },
                ],
                activeCompRegions: [
                    { startBeat: 0, endBeat: 12, takeId: 'take-1' },
                    { startBeat: 12, endBeat: 20, takeId: 'take-2' },
                    { startBeat: 20, endBeat: 32, takeId: 'take-1' },
                ],
            },
        ],
    };
}

function buildSeamInsideFadeState(clipId: string): TakeLaneStoreState {
    return {
        lanes: [
            {
                id: 'lane-1',
                trackId: TRACK_ID,
                takes: [
                    { id: 'take-1', clipId, name: 'Take 1', startBeat: 0, endBeat: 32, selected: false },
                    {
                        id: 'take-2',
                        clipId,
                        name: 'Take 2',
                        startBeat: 0,
                        endBeat: 32,
                        selected: false,
                        sourceOffsetBeats: 32,
                    },
                ],
                activeCompRegions: [
                    { startBeat: 0, endBeat: 4, takeId: 'take-1' },
                    { startBeat: 4, endBeat: 28, takeId: 'take-2' },
                    { startBeat: 28, endBeat: 32, takeId: 'take-1' },
                ],
            },
        ],
    };
}

function projectSinglePlayback(clip: ReturnType<typeof resolveTrackClipsWithComping>[number]) {
    const list = projectOfflineAudioClipPlaybacks({
        clip,
        bufferDurationSeconds: 32,
        regionStartBeat: 0,
        regionStartSec: 0,
        durationSeconds: 20,
        compensationDelay: 0,
        projectBeatToSeconds: (beat) => beat * 0.5,
        resolveTempoAtBeat: () => 120,
    });
    expect(list).toHaveLength(1);
    return list[0]!;
}

const stubTransport: NativeGraphTransport = {
    registerTimelineSample: () => Promise.reject(new Error('unused')),
    beginLevainBank: () => Promise.reject(new Error('unused')),
    registerLevainSample: () => Promise.reject(new Error('unused')),
    commitLevainBank: () => Promise.reject(new Error('unused')),
    releaseLevainBank: () => Promise.reject(new Error('unused')),
    renderGraphOffline: () => Promise.reject(new Error('unused')),
    beginGraphOffline: () => Promise.reject(new Error('unused')),
    nextGraphOfflineSection: () => Promise.reject(new Error('unused')),
    mapGraphBatch: () => Promise.reject(new Error('unused')),
    applyGraphCommands: () => Promise.reject(new Error('unused')),
};

const availableNativeProbe: NativeGraphAvailability = {
    available: true,
    transport: stubTransport,
    graphCapabilities: { fractionalClipFadeIntervals: true },
};

describe('resolveTrackClipsWithComping fade slicing', () => {
    beforeEach(() => {
        tempoMapStore.set({ changes: [{ id: 'flat-120', beat: 0, tempo: 120, curve: 'instant' }] });
        takeLaneStore.set({ lanes: [] });
    });

    afterEach(() => {
        takeLaneStore.set({ lanes: [] });
        tempoMapStore.set({ changes: [] });
    });

    it('matches live Arrangement resolver for the #9043 3-piece comp, seam-inside-fade, and base gaps', () => {
        const clip = makeAudioClip({ startBeat: 0, endBeat: 32, fadeInBeats: 8, fadeOutBeats: 8 });

        const threePieceState = buildThreePieceCompState(clip.id);
        takeLaneStore.set(threePieceState);
        expect(resolveTrackClipsWithComping(TRACK_ID, [clip], threePieceState)).toEqual(
            resolveClipsWithComping(TRACK_ID, [clip])
        );

        const seamInsideFadeState = buildSeamInsideFadeState(clip.id);
        takeLaneStore.set(seamInsideFadeState);
        expect(resolveTrackClipsWithComping(TRACK_ID, [clip], seamInsideFadeState)).toEqual(
            resolveClipsWithComping(TRACK_ID, [clip])
        );

        const baseGapState: TakeLaneStoreState = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: TRACK_ID,
                    takes: [
                        {
                            id: 'take-2',
                            clipId: clip.id,
                            name: 'Take 2',
                            startBeat: 0,
                            endBeat: 32,
                            selected: false,
                            sourceOffsetBeats: 32,
                        },
                    ],
                    activeCompRegions: [{ startBeat: 4, endBeat: 20, takeId: 'take-2' }],
                },
            ],
        };
        takeLaneStore.set(baseGapState);
        const baseGapOffline = resolveTrackClipsWithComping(TRACK_ID, [clip], baseGapState);
        expect(baseGapOffline).toEqual(resolveClipsWithComping(TRACK_ID, [clip]));
        expect(baseGapOffline).toHaveLength(3);
        expect(baseGapOffline[0]).toMatchObject({
            startBeat: 0,
            endBeat: 4,
            fadeInBeats: 4,
            fadeInEndGain: 0.5,
            fadeOutBeats: 0,
        });
        expectNoPartialKeys(baseGapOffline[0]!, ['fadeInEndGain']);
        expect(baseGapOffline[1]).toMatchObject({
            startBeat: 4,
            endBeat: 20,
            fadeInBeats: 4,
            fadeInStartGain: 0.5,
            fadeOutBeats: 0,
        });
        expectNoPartialKeys(baseGapOffline[1]!, ['fadeInStartGain']);
        expect(baseGapOffline[2]).toMatchObject({
            startBeat: 20,
            endBeat: 32,
            fadeInBeats: 0,
            fadeOutBeats: 8,
            fadeOutStartGain: 1,
        });
        expectNoPartialKeys(baseGapOffline[2]!, ['fadeOutStartGain']);
    });

    it('keeps MIDI comping fades untouched and matches live Arrangement resolver', () => {
        const midiClip: Clip = {
            id: 'midi-1',
            trackId: TRACK_ID,
            name: 'MIDI',
            startBeat: 0,
            endBeat: 32,
            type: 'midi',
            fadeInBeats: 2,
            fadeOutBeats: 2,
            gain: 1,
            color: '#000',
            locked: false,
            muted: false,
        };
        const midiState: TakeLaneStoreState = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: TRACK_ID,
                    takes: [
                        {
                            id: 'take-1',
                            clipId: midiClip.id,
                            name: 'Take 1',
                            startBeat: 0,
                            endBeat: 32,
                            selected: false,
                        },
                    ],
                    activeCompRegions: [{ startBeat: 12, endBeat: 20, takeId: 'take-1' }],
                },
            ],
        };
        takeLaneStore.set(midiState);

        const offline = resolveTrackClipsWithComping(TRACK_ID, [midiClip], midiState);
        const live = resolveClipsWithComping(TRACK_ID, [midiClip]);

        expect(offline).toEqual(live);
        expect(offline).toHaveLength(3);
        for (const fragment of offline) {
            expect(fragment.fadeInBeats).toBe(2);
            expect(fragment.fadeOutBeats).toBe(2);
            expectNoPartialKeys(fragment);
        }
    });

    it('projects accurate Web Audio and native micro-fade behavior for the #9043 3-piece comp', () => {
        const clip = makeAudioClip({ startBeat: 0, endBeat: 32, fadeInBeats: 8, fadeOutBeats: 8 });
        const state = buildThreePieceCompState(clip.id);
        takeLaneStore.set(state);

        const resolved = resolveTrackClipsWithComping(TRACK_ID, [clip], state);
        expect(resolved).toHaveLength(3);

        const [p1, p2, p3] = resolved.map(projectSinglePlayback);
        expect(p1).toBeDefined();
        expect(p2).toBeDefined();
        expect(p3).toBeDefined();
        if (!p1 || !p2 || !p3) {
            throw new Error('Expected 3 projected playbacks');
        }

        // Piece 1 [0, 12]: 8-beat (4s) fade-in, not clamped to 6 beats (3s); only micro-fade at beat 12 (6s).
        expect(p1.startSec).toBe(0);
        expect(p1.playDuration).toBe(6);
        expect(p1.fadeIn).toEqual({ userEndSec: 4, endGain: 1 });
        expect(p1.fadeOut).toEqual({ userStartSec: undefined });

        const g1 = recordGainCalls();
        scheduleOfflineClipSource({
            context: g1.context,
            destinationNode: g1.destinationNode,
            buffer: { duration: 32 } as AudioBuffer,
            ...p1,
            microFadeSeconds: MICRO_FADE_SECONDS,
        });
        expect(g1.calls.filter((call) => call.node === 0)).toEqual([
            { node: 0, op: 'set', gain: 0, time: 0 },
            { node: 0, op: 'linear', gain: 1, time: 4 },
            { node: 0, op: 'set', gain: 1, time: 6 - MICRO_FADE_SECONDS },
            { node: 0, op: 'linear', gain: 0, time: 6 },
        ]);
        const native1 = projectNativeClipFade(p1);
        expect(native1.fadeOut).toEqual({});
        expect(native1.microFadeSeconds).toBe(MICRO_FADE_SECONDS);

        // Piece 2 [12, 20]: no clip fade-in or fade-out, only click-preventing micro-fades at both seams.
        expect(p2.startSec).toBe(6);
        expect(p2.playDuration).toBe(4);
        expect(p2.fadeIn).toEqual({ userEndSec: undefined });
        expect(p2.fadeOut).toEqual({ userStartSec: undefined });

        const g2 = recordGainCalls();
        scheduleOfflineClipSource({
            context: g2.context,
            destinationNode: g2.destinationNode,
            buffer: { duration: 32 } as AudioBuffer,
            ...p2,
            microFadeSeconds: MICRO_FADE_SECONDS,
        });
        expect(g2.calls.filter((call) => call.node === 0)).toEqual([
            { node: 0, op: 'set', gain: 1, time: 6 },
            { node: 0, op: 'set', gain: 0, time: 6 },
            { node: 0, op: 'linear', gain: 1, time: 6 + MICRO_FADE_SECONDS },
            { node: 0, op: 'set', gain: 1, time: 10 - MICRO_FADE_SECONDS },
            { node: 0, op: 'linear', gain: 0, time: 10 },
        ]);
        expect(projectNativeClipFade(p2)).toEqual({
            fadeIn: {},
            fadeOut: {},
            microFadeSeconds: MICRO_FADE_SECONDS,
        });

        // Piece 3 [20, 32]: only micro-fade-in at beat 20 (10s), and 8-beat (4s) fade-out starting at beat 24 (12s).
        expect(p3.startSec).toBe(10);
        expect(p3.playDuration).toBe(6);
        expect(p3.fadeIn).toEqual({ userEndSec: undefined });
        expect(p3.fadeOut).toEqual({ userStartSec: 12, startGain: 1 });

        const g3 = recordGainCalls();
        scheduleOfflineClipSource({
            context: g3.context,
            destinationNode: g3.destinationNode,
            buffer: { duration: 32 } as AudioBuffer,
            ...p3,
            microFadeSeconds: MICRO_FADE_SECONDS,
        });
        expect(g3.calls.filter((call) => call.node === 0)).toEqual([
            { node: 0, op: 'set', gain: 0, time: 10 },
            { node: 0, op: 'linear', gain: 1, time: 10 + MICRO_FADE_SECONDS },
            { node: 0, op: 'set', gain: 1, time: 12 },
            { node: 0, op: 'linear', gain: 0, time: 16 },
        ]);
        const native3 = projectNativeClipFade(p3);
        expect(native3.fadeIn).toEqual({});
        expect(native3.microFadeSeconds).toBe(MICRO_FADE_SECONDS);
    });

    it('schedules continuous 0.5 gain seams without micro-fade dips when a comp seam splits inside a fade', () => {
        const clip = makeAudioClip({ startBeat: 0, endBeat: 32, fadeInBeats: 8, fadeOutBeats: 8 });
        const state = buildSeamInsideFadeState(clip.id);
        takeLaneStore.set(state);

        const resolved = resolveTrackClipsWithComping(TRACK_ID, [clip], state);
        expect(resolved).toHaveLength(3);

        const [head, middle, tail] = resolved.map(projectSinglePlayback);
        expect(head).toBeDefined();
        expect(middle).toBeDefined();
        expect(tail).toBeDefined();
        if (!head || !middle || !tail) {
            throw new Error('Expected 3 projected playbacks');
        }

        expect(head.fadeIn).toEqual({ userEndSec: 2, endGain: 0.5 });
        expect(head.fadeOut).toBeUndefined();
        const gHead = recordGainCalls();
        scheduleOfflineClipSource({
            context: gHead.context,
            destinationNode: gHead.destinationNode,
            buffer: { duration: 32 } as AudioBuffer,
            ...head,
            microFadeSeconds: MICRO_FADE_SECONDS,
        });
        expect(gHead.calls.filter((call) => call.node === 0)).toEqual([
            { node: 0, op: 'set', gain: 0, time: 0 },
            { node: 0, op: 'linear', gain: 0.5, time: 2 },
        ]);

        expect(middle.fadeIn).toEqual({ userEndSec: 4, startGain: 0.5 });
        expect(middle.fadeOut).toEqual({ userStartSec: 12, endGain: 0.5 });
        const gMiddle = recordGainCalls();
        scheduleOfflineClipSource({
            context: gMiddle.context,
            destinationNode: gMiddle.destinationNode,
            buffer: { duration: 32 } as AudioBuffer,
            ...middle,
            microFadeSeconds: MICRO_FADE_SECONDS,
        });
        expect(gMiddle.calls.filter((call) => call.node === 0)).toEqual([
            { node: 0, op: 'set', gain: 0.5, time: 2 },
            { node: 0, op: 'linear', gain: 1, time: 4 },
            { node: 0, op: 'set', gain: 1, time: 12 },
            { node: 0, op: 'linear', gain: 0.5, time: 14 },
        ]);

        expect(tail.fadeIn).toBeUndefined();
        expect(tail.fadeOut).toEqual({ userStartSec: 14, startGain: 0.5 });
        const gTail = recordGainCalls();
        scheduleOfflineClipSource({
            context: gTail.context,
            destinationNode: gTail.destinationNode,
            buffer: { duration: 32 } as AudioBuffer,
            ...tail,
            microFadeSeconds: MICRO_FADE_SECONDS,
        });
        expect(gTail.calls.filter((call) => call.node === 0)).toEqual([
            { node: 0, op: 'set', gain: 0.5, time: 14 },
            { node: 0, op: 'linear', gain: 0, time: 16 },
        ]);
    });

    it('strips cut-edge skipMicroFadeIn/skipMicroFadeOut in offline comp resolution and keeps seam micro-fades', () => {
        const clip = makeAudioClip({
            startBeat: 0,
            endBeat: 32,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            skipMicroFadeIn: true,
            skipMicroFadeOut: true,
        });

        const threePieceState = buildThreePieceCompState(clip.id);
        takeLaneStore.set(threePieceState);
        const offlineThree = resolveTrackClipsWithComping(TRACK_ID, [clip], threePieceState);
        expect(offlineThree).toEqual(resolveClipsWithComping(TRACK_ID, [clip]));
        expect(offlineThree).toHaveLength(3);

        expect(offlineThree[0]!.skipMicroFadeIn).toBe(true);
        expect(Object.hasOwn(offlineThree[0]!, 'skipMicroFadeOut')).toBe(false);
        expect(Object.hasOwn(offlineThree[1]!, 'skipMicroFadeIn')).toBe(false);
        expect(Object.hasOwn(offlineThree[1]!, 'skipMicroFadeOut')).toBe(false);
        expect(Object.hasOwn(offlineThree[2]!, 'skipMicroFadeIn')).toBe(false);
        expect(offlineThree[2]!.skipMicroFadeOut).toBe(true);

        const [p1, p2, p3] = offlineThree.map(projectSinglePlayback);
        expect(p1).toBeDefined();
        expect(p2).toBeDefined();
        expect(p3).toBeDefined();
        if (!p1 || !p2 || !p3) {
            throw new Error('Expected 3 projected playbacks');
        }
        expect(p1.fadeIn).toBeUndefined();
        expect(p1.fadeOut).toEqual({ userStartSec: undefined });
        expect(p2.fadeIn).toEqual({ userEndSec: undefined });
        expect(p2.fadeOut).toEqual({ userStartSec: undefined });
        expect(p3.fadeIn).toEqual({ userEndSec: undefined });
        expect(p3.fadeOut).toBeUndefined();

        const baseGapState: TakeLaneStoreState = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: TRACK_ID,
                    takes: [
                        {
                            id: 'take-2',
                            clipId: clip.id,
                            name: 'Take 2',
                            startBeat: 0,
                            endBeat: 32,
                            selected: false,
                            sourceOffsetBeats: 32,
                        },
                    ],
                    activeCompRegions: [{ startBeat: 12, endBeat: 20, takeId: 'take-2' }],
                },
            ],
        };
        takeLaneStore.set(baseGapState);
        const offlineBaseGap = resolveTrackClipsWithComping(TRACK_ID, [clip], baseGapState);
        expect(offlineBaseGap).toEqual(resolveClipsWithComping(TRACK_ID, [clip]));
        expect(offlineBaseGap).toHaveLength(3);
        expect(offlineBaseGap[0]!.skipMicroFadeIn).toBe(true);
        expect(Object.hasOwn(offlineBaseGap[0]!, 'skipMicroFadeOut')).toBe(false);
        expect(Object.hasOwn(offlineBaseGap[1]!, 'skipMicroFadeIn')).toBe(false);
        expect(Object.hasOwn(offlineBaseGap[1]!, 'skipMicroFadeOut')).toBe(false);
        expect(Object.hasOwn(offlineBaseGap[2]!, 'skipMicroFadeIn')).toBe(false);
        expect(offlineBaseGap[2]!.skipMicroFadeOut).toBe(true);
    });

    it('gates comped faded audio clips off native export and declines partial fades in native builder', async () => {
        const clip = makeAudioClip({ startBeat: 0, endBeat: 32, fadeInBeats: 8, fadeOutBeats: 8 });
        const track = makeTrack([clip]);
        const state = buildThreePieceCompState(clip.id);

        const selection = await selectOfflineRenderEngine(
            {
                frameCount: 48000 * 16,
                renderableTracks: [track],
                scheduledTracks: [track],
                sidechainRoutes: [],
                takeLanes: state,
            },
            availableNativeProbe
        );

        expect(selection).toEqual({
            engine: 'web-audio/offline',
            reason: 'track "Track 1" plays a clip partial fade the native render does not apply',
            degraded: true,
        });

        const resolved = resolveTrackClipsWithComping(TRACK_ID, [clip], state);
        const partialPiece = resolved[0]!;
        const buffers = new Map<string, AudioBuffer>([['buf-1', { duration: 32 } as AudioBuffer]]);
        const result = buildNativeTrackClipCommands(
            {
                buffers,
                regionStartBeat: 0,
                regionStartSec: 0,
                durationSeconds: 20,
                regionEndSeconds: undefined,
                sampleRate: 48000,
                projectBeatToSeconds: (beat) => beat * 0.5,
                resolveClipTempo: () => 120,
                audibleDurationSeconds: 20,
                supportsFractionalFades: true,
                onBufferScheduled: vi.fn(),
                warn: vi.fn(),
            },
            {
                track,
                clip: partialPiece,
                compensationDelay: 0,
                remainingClipSlots: 16,
                contributesAudio: true,
            }
        );

        expect(result).toEqual({
            outcome: 'declined',
            reason: 'track "Track 1" plays a clip partial fade the native render does not apply',
        });
    });
});
