import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type Clip, takeLaneStore, type TakeLaneStoreState } from '#/modules/Arrangement/stores';
import { resolveClipsWithComping } from '#/modules/Arrangement/useCases';
import { tempoMapStore } from '#/modules/Transport/stores';
import { MICRO_FADE_SECONDS } from '#/utils/clipFadeScheduleClamp';

import { projectNativeClipFade } from '../projectNativeClipFade';
import { projectOfflineAudioClipPlaybacks } from '../projectOfflineAudioClipPlaybacks';
import { resolveTrackClipsWithComping } from '../resolveTrackClipsWithComping';
import { scheduleOfflineClipSource } from '../scheduleOfflineClipSource';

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

        const seamInsideFadeState: TakeLaneStoreState = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: TRACK_ID,
                    takes: [
                        { id: 'take-1', clipId: clip.id, name: 'Take 1', startBeat: 0, endBeat: 32, selected: false },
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
                    activeCompRegions: [
                        { startBeat: 0, endBeat: 4, takeId: 'take-1' },
                        { startBeat: 4, endBeat: 28, takeId: 'take-2' },
                        { startBeat: 28, endBeat: 32, takeId: 'take-1' },
                    ],
                },
            ],
        };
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
        expect(resolveTrackClipsWithComping(TRACK_ID, [clip], baseGapState)).toEqual(
            resolveClipsWithComping(TRACK_ID, [clip])
        );
    });

    it('projects accurate Web Audio and native micro-fade behavior for the #9043 3-piece comp', () => {
        const clip = makeAudioClip({ startBeat: 0, endBeat: 32, fadeInBeats: 8, fadeOutBeats: 8 });
        const state = buildThreePieceCompState(clip.id);
        takeLaneStore.set(state);

        const resolved = resolveTrackClipsWithComping(TRACK_ID, [clip], state);
        expect(resolved).toHaveLength(3);

        const playbacks = resolved.map((fragment) => {
            const list = projectOfflineAudioClipPlaybacks({
                clip: fragment,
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
        });

        const [p1, p2, p3] = playbacks;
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
        // At beat 4 (2s), linear ramp 0 -> 1 over [0, 4] is 0.5; at beat 8 (4s), gain reaches 1.0.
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
        // Linear ramp 1 -> 0 over [12, 16] has gain 0.5 at beat 28 (14s).
        const native3 = projectNativeClipFade(p3);
        expect(native3.fadeIn).toEqual({});
        expect(native3.microFadeSeconds).toBe(MICRO_FADE_SECONDS);
    });
});
