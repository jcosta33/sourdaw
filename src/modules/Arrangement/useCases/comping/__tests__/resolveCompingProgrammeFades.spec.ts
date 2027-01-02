import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { automationStore } from '#/modules/Automation/stores';
import { clearUndoHistory } from '#/modules/Command/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { tempoMapStore } from '#/modules/Transport/stores';
import { PARTIAL_FADE_ENDPOINT_KEYS } from '#/utils/clipFadeEnvelope';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type TempoTimeline } from '../../../models/TempoTimeline';
import { type Clip } from '../../../models/Track';
import { __resetGainEnvelopesForTest } from '../../../stores/gainEnvelopeStore';
import { takeLaneStore, type TakeLaneStoreState } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { splitClip } from '../../clipEditing/splitClip';
import { resolveClipsWithComping } from '../../resolveComping';
import { flattenComp } from '../flattenComp';
import { resolveCompingProgramme } from '../resolveCompingProgramme';

const TRACK_ID = 'track-1';
const EMPTY_MIDI = { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} };

const flatTimeline120: TempoTimeline = {
    secondsAtBeat: (beat) => beat * 0.5,
    beatAtSeconds: (seconds) => seconds * 2,
    tempoAtBeat: () => 120,
};

function makeAudioClip(overrides: Partial<Clip> = {}): Clip {
    return ClipDummy.create({
        id: 'clip-1',
        trackId: TRACK_ID,
        name: 'Audio',
        startBeat: 0,
        endBeat: 32,
        type: 'audio',
        audioBufferId: 'buf-1',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        ...overrides,
    });
}

function makeMidiClip(overrides: Partial<Clip> = {}): Clip {
    const clip = ClipDummy.create({
        id: 'midi-1',
        trackId: TRACK_ID,
        name: 'MIDI',
        startBeat: 0,
        endBeat: 32,
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        ...overrides,
    });
    if (!Object.hasOwn(overrides, 'audioBufferId')) {
        delete clip.audioBufferId;
    }
    return clip;
}

function expectNoPartialKeys(clip: Partial<Record<string, unknown>>, allowed: readonly string[] = []): void {
    const presentDisallowed = PARTIAL_FADE_ENDPOINT_KEYS.filter(
        (key) => !allowed.includes(key) && Object.hasOwn(clip, key)
    );
    expect(presentDisallowed).toEqual([]);
}

describe('resolveCompingProgramme fade slicing', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        clearUndoHistory();
        tempoMapStore.set({ changes: [{ id: 'flat-120', beat: 0, tempo: 120, curve: 'instant' }] });
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        takeLaneStore.set({ lanes: [] });
        midiStore.set(EMPTY_MIDI);
        automationStore.set({ lanes: [] });
        __resetGainEnvelopesForTest();
    });

    afterEach(() => {
        clearUndoHistory();
        tempoMapStore.set({ changes: [] });
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        takeLaneStore.set({ lanes: [] });
        midiStore.set(EMPTY_MIDI);
        automationStore.set({ lanes: [] });
        __resetGainEnvelopesForTest();
    });

    it('slices outer fades onto outer pieces and leaves interior piece unfaded (#9043)', () => {
        const sourceClip = makeAudioClip({ startBeat: 0, endBeat: 32, fadeInBeats: 8, fadeOutBeats: 8 });
        const laneState: TakeLaneStoreState = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: TRACK_ID,
                    takes: [
                        {
                            id: 'take-1',
                            clipId: sourceClip.id,
                            name: 'Take 1',
                            startBeat: 0,
                            endBeat: 32,
                            selected: false,
                        },
                        {
                            id: 'take-2',
                            clipId: sourceClip.id,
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

        const resolved = resolveCompingProgramme(TRACK_ID, [sourceClip], laneState, flatTimeline120);

        expect(resolved).toHaveLength(3);
        const [piece1, piece2, piece3] = resolved;

        expect(piece1!.startBeat).toBe(0);
        expect(piece1!.endBeat).toBe(12);
        expect(piece1!.fadeInBeats).toBe(8);
        expect(piece1!.fadeInEndGain).toBe(1);
        expect(piece1!.fadeOutBeats).toBe(0);
        expectNoPartialKeys(piece1!, ['fadeInEndGain']);

        expect(piece2!.startBeat).toBe(12);
        expect(piece2!.endBeat).toBe(20);
        expect(piece2!.fadeInBeats).toBe(0);
        expect(piece2!.fadeOutBeats).toBe(0);
        expectNoPartialKeys(piece2!);

        expect(piece3!.startBeat).toBe(20);
        expect(piece3!.endBeat).toBe(32);
        expect(piece3!.fadeInBeats).toBe(0);
        expect(piece3!.fadeOutBeats).toBe(8);
        expect(piece3!.fadeOutStartGain).toBe(1);
        expectNoPartialKeys(piece3!, ['fadeOutStartGain']);
    });

    it('slices a seam inside a fade accurately with continuous gain endpoints', () => {
        const sourceClip = makeAudioClip({ startBeat: 0, endBeat: 32, fadeInBeats: 8, fadeOutBeats: 8 });
        const laneState: TakeLaneStoreState = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: TRACK_ID,
                    takes: [
                        {
                            id: 'take-1',
                            clipId: sourceClip.id,
                            name: 'Take 1',
                            startBeat: 0,
                            endBeat: 32,
                            selected: false,
                        },
                        {
                            id: 'take-2',
                            clipId: sourceClip.id,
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

        const resolved = resolveCompingProgramme(TRACK_ID, [sourceClip], laneState, flatTimeline120);

        expect(resolved).toHaveLength(3);
        const [head, middle, tail] = resolved;

        expect(head!.fadeInBeats).toBe(4);
        expect(head!.fadeInEndGain).toBeCloseTo(0.5, 10);
        expect(head!.fadeOutBeats).toBe(0);
        expectNoPartialKeys(head!, ['fadeInEndGain']);

        expect(middle!.fadeInBeats).toBe(4);
        expect(middle!.fadeInStartGain).toBeCloseTo(0.5, 10);
        expect(middle!.fadeOutBeats).toBe(4);
        expect(middle!.fadeOutEndGain).toBeCloseTo(0.5, 10);
        expectNoPartialKeys(middle!, ['fadeInStartGain', 'fadeOutEndGain']);

        expect(tail!.fadeInBeats).toBe(0);
        expect(tail!.fadeOutBeats).toBe(4);
        expect(tail!.fadeOutStartGain).toBeCloseTo(0.5, 10);
        expectNoPartialKeys(tail!, ['fadeOutStartGain']);
    });

    it('slices fades onto base-gap windows around comp regions', () => {
        const sourceClip = makeAudioClip({ startBeat: 0, endBeat: 32, fadeInBeats: 8, fadeOutBeats: 8 });

        const centeredState: TakeLaneStoreState = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: TRACK_ID,
                    takes: [
                        {
                            id: 'take-2',
                            clipId: sourceClip.id,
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

        const centered = resolveCompingProgramme(TRACK_ID, [sourceClip], centeredState, flatTimeline120);
        expect(centered).toHaveLength(3);
        expect(centered[0]).toMatchObject({
            startBeat: 0,
            endBeat: 12,
            fadeInBeats: 8,
            fadeInEndGain: 1,
            fadeOutBeats: 0,
        });
        expectNoPartialKeys(centered[0]!, ['fadeInEndGain']);
        expect(centered[1]).toMatchObject({ startBeat: 12, endBeat: 20, fadeInBeats: 0, fadeOutBeats: 0 });
        expectNoPartialKeys(centered[1]!);
        expect(centered[2]).toMatchObject({
            startBeat: 20,
            endBeat: 32,
            fadeInBeats: 0,
            fadeOutBeats: 8,
            fadeOutStartGain: 1,
        });
        expectNoPartialKeys(centered[2]!, ['fadeOutStartGain']);

        const insideFadeState: TakeLaneStoreState = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: TRACK_ID,
                    takes: [
                        {
                            id: 'take-2',
                            clipId: sourceClip.id,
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

        const insideFade = resolveCompingProgramme(TRACK_ID, [sourceClip], insideFadeState, flatTimeline120);
        expect(insideFade).toHaveLength(3);
        expect(insideFade[0]).toMatchObject({
            startBeat: 0,
            endBeat: 4,
            fadeInBeats: 4,
            fadeInEndGain: 0.5,
            fadeOutBeats: 0,
        });
        expectNoPartialKeys(insideFade[0]!, ['fadeInEndGain']);
        expect(insideFade[1]).toMatchObject({
            startBeat: 4,
            endBeat: 20,
            fadeInBeats: 4,
            fadeInStartGain: 0.5,
            fadeOutBeats: 0,
        });
        expectNoPartialKeys(insideFade[1]!, ['fadeInStartGain']);
        expect(insideFade[2]).toMatchObject({
            startBeat: 20,
            endBeat: 32,
            fadeInBeats: 0,
            fadeOutBeats: 8,
            fadeOutStartGain: 1,
        });
        expectNoPartialKeys(insideFade[2]!, ['fadeOutStartGain']);
    });

    it('slices the selected source clip fades and strips stale partial-fade keys', () => {
        const clipA = makeAudioClip({ id: 'clip-a', startBeat: 0, endBeat: 32, fadeInBeats: 8, fadeOutBeats: 8 });
        const clipB = makeAudioClip({
            id: 'clip-b',
            startBeat: 0,
            endBeat: 32,
            audioBufferId: 'buf-b',
            fadeInBeats: 0,
            fadeOutBeats: 0,
            fadeInStartGain: 0.2,
            fadeInEndGain: 0.8,
            fadeOutStartGain: 0.7,
            fadeOutEndGain: 0.3,
        });
        const clipC = makeAudioClip({
            id: 'clip-c',
            startBeat: 0,
            endBeat: 32,
            audioBufferId: 'buf-c',
            fadeInBeats: 4,
            fadeOutBeats: 4,
        });
        const laneState: TakeLaneStoreState = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: TRACK_ID,
                    takes: [
                        { id: 'take-c', clipId: 'clip-c', name: 'Take C', startBeat: 0, endBeat: 32, selected: false },
                        { id: 'take-b', clipId: 'clip-b', name: 'Take B', startBeat: 0, endBeat: 32, selected: false },
                        { id: 'take-a', clipId: 'clip-a', name: 'Take A', startBeat: 0, endBeat: 32, selected: false },
                    ],
                    activeCompRegions: [
                        { startBeat: 0, endBeat: 12, takeId: 'take-c' },
                        { startBeat: 12, endBeat: 20, takeId: 'take-b' },
                        { startBeat: 20, endBeat: 32, takeId: 'take-a' },
                    ],
                },
            ],
        };

        const resolved = resolveCompingProgramme(TRACK_ID, [clipA, clipB, clipC], laneState, flatTimeline120);

        expect(resolved).toHaveLength(3);
        expect(resolved[0]).toMatchObject({ id: 'clip-c', fadeInBeats: 4, fadeOutBeats: 0 });
        expectNoPartialKeys(resolved[0]!);

        expect(resolved[1]).toMatchObject({ id: 'clip-b', fadeInBeats: 0, fadeOutBeats: 0 });
        expectNoPartialKeys(resolved[1]!);

        expect(resolved[2]).toMatchObject({
            id: 'clip-a',
            fadeInBeats: 0,
            fadeOutBeats: 8,
            fadeOutStartGain: 1,
        });
        expectNoPartialKeys(resolved[2]!, ['fadeOutStartGain']);
    });

    it('leaves MIDI comping fades untouched on both take regions and base gaps', () => {
        const midiClip = makeMidiClip({ startBeat: 0, endBeat: 32, fadeInBeats: 2, fadeOutBeats: 2 });
        const laneState: TakeLaneStoreState = {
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

        const resolved = resolveCompingProgramme(TRACK_ID, [midiClip], laneState, flatTimeline120);

        expect(resolved).toHaveLength(3);
        for (const fragment of resolved) {
            expect(fragment.type).toBe('midi');
            expect(fragment.fadeInBeats).toBe(2);
            expect(fragment.fadeOutBeats).toBe(2);
            expectNoPartialKeys(fragment);
        }
    });

    it('strips skipMicroFadeIn/skipMicroFadeOut on cut seams and shifted takes while keeping outer edges', () => {
        const sourceClip = makeAudioClip({
            startBeat: 0,
            endBeat: 32,
            fadeInBeats: 8,
            fadeOutBeats: 8,
            skipMicroFadeIn: true,
            skipMicroFadeOut: true,
        });

        const fullShiftedState: TakeLaneStoreState = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: TRACK_ID,
                    takes: [
                        {
                            id: 'take-2',
                            clipId: sourceClip.id,
                            name: 'Take 2',
                            startBeat: 0,
                            endBeat: 32,
                            selected: false,
                            sourceOffsetBeats: 32,
                        },
                    ],
                    activeCompRegions: [{ startBeat: 0, endBeat: 32, takeId: 'take-2' }],
                },
            ],
        };
        const [fullShifted] = resolveCompingProgramme(TRACK_ID, [sourceClip], fullShiftedState, flatTimeline120);
        expect(Object.hasOwn(fullShifted!, 'skipMicroFadeIn')).toBe(false);
        expect(Object.hasOwn(fullShifted!, 'skipMicroFadeOut')).toBe(false);

        const baseGapState: TakeLaneStoreState = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: TRACK_ID,
                    takes: [
                        {
                            id: 'take-2',
                            clipId: sourceClip.id,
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
        const baseGapResolved = resolveCompingProgramme(TRACK_ID, [sourceClip], baseGapState, flatTimeline120);
        expect(baseGapResolved[0]!.skipMicroFadeIn).toBe(true);
        expect(Object.hasOwn(baseGapResolved[0]!, 'skipMicroFadeOut')).toBe(false);
        expect(Object.hasOwn(baseGapResolved[1]!, 'skipMicroFadeIn')).toBe(false);
        expect(Object.hasOwn(baseGapResolved[1]!, 'skipMicroFadeOut')).toBe(false);
        expect(Object.hasOwn(baseGapResolved[2]!, 'skipMicroFadeIn')).toBe(false);
        expect(baseGapResolved[2]!.skipMicroFadeOut).toBe(true);

        const threePieceState: TakeLaneStoreState = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: TRACK_ID,
                    takes: [
                        {
                            id: 'take-1',
                            clipId: sourceClip.id,
                            name: 'Take 1',
                            startBeat: 0,
                            endBeat: 32,
                            selected: false,
                        },
                        {
                            id: 'take-2',
                            clipId: sourceClip.id,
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
        const threePieceResolved = resolveCompingProgramme(TRACK_ID, [sourceClip], threePieceState, flatTimeline120);
        expect(threePieceResolved[0]!.skipMicroFadeIn).toBe(true);
        expect(Object.hasOwn(threePieceResolved[0]!, 'skipMicroFadeOut')).toBe(false);
        expect(Object.hasOwn(threePieceResolved[1]!, 'skipMicroFadeIn')).toBe(false);
        expect(Object.hasOwn(threePieceResolved[1]!, 'skipMicroFadeOut')).toBe(false);
        expect(Object.hasOwn(threePieceResolved[2]!, 'skipMicroFadeIn')).toBe(false);
        expect(threePieceResolved[2]!.skipMicroFadeOut).toBe(true);

        const track = TrackDummy.create({ id: TRACK_ID, kind: 'audio', clips: [sourceClip] });
        trackStore.set({ tracks: [track], selectedTrackId: TRACK_ID, ghostClips: [] });
        takeLaneStore.set(threePieceState);
        expect(flattenComp(TRACK_ID)).toBe(true);

        const flattened = trackStore.value!.tracks[0]!.clips;
        expect(flattened[0]!.skipMicroFadeIn).toBe(true);
        expect(Object.hasOwn(flattened[0]!, 'skipMicroFadeOut')).toBe(false);
        expect(Object.hasOwn(flattened[1]!, 'skipMicroFadeIn')).toBe(false);
        expect(Object.hasOwn(flattened[1]!, 'skipMicroFadeOut')).toBe(false);
        expect(Object.hasOwn(flattened[2]!, 'skipMicroFadeIn')).toBe(false);
        expect(flattened[2]!.skipMicroFadeOut).toBe(true);
    });

    it('persists sliced fades through flattenComp and supports a subsequent splitClip without double-slicing', () => {
        const sourceClip = makeAudioClip({ startBeat: 0, endBeat: 32, fadeInBeats: 8, fadeOutBeats: 8 });
        const track = TrackDummy.create({ id: TRACK_ID, kind: 'audio', clips: [sourceClip] });
        trackStore.set({ tracks: [track], selectedTrackId: TRACK_ID, ghostClips: [] });
        takeLaneStore.set({
            lanes: [
                {
                    id: 'lane-1',
                    trackId: TRACK_ID,
                    takes: [
                        {
                            id: 'take-1',
                            clipId: sourceClip.id,
                            name: 'Take 1',
                            startBeat: 0,
                            endBeat: 32,
                            selected: false,
                        },
                        {
                            id: 'take-2',
                            clipId: sourceClip.id,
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
        });

        expect(flattenComp(TRACK_ID)).toBe(true);

        const flattened = trackStore.value!.tracks[0]!.clips;
        expect(flattened).toHaveLength(3);
        expect(flattened[0]).toMatchObject({
            startBeat: 0,
            endBeat: 12,
            fadeInBeats: 8,
            fadeInEndGain: 1,
            fadeOutBeats: 0,
        });
        expectNoPartialKeys(flattened[0]!, ['fadeInEndGain']);
        expect(flattened[1]).toMatchObject({ startBeat: 12, endBeat: 20, fadeInBeats: 0, fadeOutBeats: 0 });
        expectNoPartialKeys(flattened[1]!);
        expect(flattened[2]).toMatchObject({
            startBeat: 20,
            endBeat: 32,
            fadeInBeats: 0,
            fadeOutBeats: 8,
            fadeOutStartGain: 1,
        });
        expectNoPartialKeys(flattened[2]!, ['fadeOutStartGain']);

        // Splitting the flattened first clip at beat 4 slices the 8-beat fade-in once without 6-beat clamping.
        const rightId = splitClip(flattened[0]!.id, 4, 'split-right');
        expect(rightId).toBe('split-right');

        const afterSplit = trackStore.value!.tracks[0]!.clips;
        const leftPart = afterSplit.find((clip) => clip.id === flattened[0]!.id)!;
        const rightPart = afterSplit.find((clip) => clip.id === 'split-right')!;

        expect(leftPart).toMatchObject({ startBeat: 0, endBeat: 4, fadeInBeats: 4, fadeOutBeats: 0 });
        expect(leftPart.fadeInEndGain).toBeCloseTo(0.5, 10);
        expectNoPartialKeys(leftPart, ['fadeInEndGain']);

        expect(rightPart).toMatchObject({ startBeat: 4, endBeat: 12, fadeInBeats: 4, fadeOutBeats: 0 });
        expect(rightPart.fadeInStartGain).toBeCloseTo(0.5, 10);
        expectNoPartialKeys(rightPart, ['fadeInStartGain']);

        const resolvedSpans = resolveClipsWithComping(TRACK_ID, afterSplit)
            .map((clip) => ({ startBeat: clip.startBeat, endBeat: clip.endBeat }))
            .sort((left, right) => left.startBeat - right.startBeat);
        expect(resolvedSpans).toEqual([
            { startBeat: 0, endBeat: 4 },
            { startBeat: 4, endBeat: 12 },
            { startBeat: 12, endBeat: 20 },
            { startBeat: 20, endBeat: 32 },
        ]);
    });
});
