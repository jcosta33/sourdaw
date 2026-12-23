import { afterEach, describe, expect, it } from 'vitest';

import { type Clip, takeLaneStore, type TakeLaneStoreState } from '#/modules/Arrangement/stores';
import { resolveClipsWithComping } from '#/modules/Arrangement/useCases';
import { readSecondsAtBeat, readTempoAtBeat, tempoMapStore } from '#/modules/Transport/stores';
import { captureAudioSourceSnapshot } from '#/utils/audioSourceTime';
import { boundStretchRatio } from '#/utils/stretchRatioBound';

import { projectOfflineAudioClipPlaybacks } from '../projectOfflineAudioClipPlaybacks';
import { resolveTrackClipsWithComping } from '../resolveTrackClipsWithComping';

type Take = TakeLaneStoreState['lanes'][number]['takes'][number];
type TempoChange = NonNullable<typeof tempoMapStore.value>['changes'][number];

const SAMPLE_RATE = 48000;
const BUFFER_DURATION_SECONDS = 1000;
const FLAT_TEMPO: TempoChange[] = [{ id: 'flat', beat: 0, tempo: 120, curve: 'instant' }];
const CHANGING_TEMPO: TempoChange[] = [
    { id: 't0', beat: 0, tempo: 120, curve: 'instant' },
    { id: 't1', beat: 4, tempo: 90, curve: 'instant' },
];

const tempoCases = [
    { name: 'constant 120 BPM', changes: FLAT_TEMPO },
    { name: 'tempo change 120 to 90 BPM at beat 4', changes: CHANGING_TEMPO },
] as const;

afterEach(() => {
    takeLaneStore.set({ lanes: [] });
    tempoMapStore.set({ changes: FLAT_TEMPO });
});

function makeAudioClip(overrides: Partial<Extract<Clip, { type: 'audio' }>> = {}): Extract<Clip, { type: 'audio' }> {
    return {
        id: 'clip-1',
        trackId: 't1',
        name: 'Stretched Audio',
        startBeat: 0,
        endBeat: 12,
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

function makeMidiClip(overrides: Partial<Extract<Clip, { type: 'midi' }>> = {}): Extract<Clip, { type: 'midi' }> {
    return {
        id: 'midi-1',
        trackId: 't1',
        name: 'MIDI Clip',
        startBeat: 0,
        endBeat: 12,
        type: 'midi',
        midiOffsetBeats: 0.5,
        notes: [],
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#000',
        locked: false,
        muted: false,
        ...overrides,
    };
}

function makeLane(
    takes: Take[],
    activeCompRegions: TakeLaneStoreState['lanes'][number]['activeCompRegions'],
    baseGapAudioSources?: TakeLaneStoreState['lanes'][number]['baseGapAudioSources']
): TakeLaneStoreState {
    const lane: TakeLaneStoreState['lanes'][number] = {
        id: 'lane-1',
        trackId: 't1',
        takes,
        activeCompRegions,
    };
    if (baseGapAudioSources) {
        lane.baseGapAudioSources = baseGapAudioSources;
    }
    return { lanes: [lane] };
}

function secondsAtBeat(beat: number): number {
    return readSecondsAtBeat({ beat });
}

function tempoAtBeat(beat: number): number {
    return readTempoAtBeat({ beat });
}

function firstSourceSeek(clip: Extract<Clip, { type: 'audio' }>, regionStartBeat: number) {
    const [playback] = projectOfflineAudioClipPlaybacks({
        clip,
        bufferDurationSeconds: BUFFER_DURATION_SECONDS,
        regionStartBeat,
        regionStartSec: secondsAtBeat(regionStartBeat),
        durationSeconds: BUFFER_DURATION_SECONDS,
        compensationDelay: 0,
        projectBeatToSeconds: secondsAtBeat,
        resolveTempoAtBeat: tempoAtBeat,
    });
    expect(playback).toBeDefined();
    return {
        bufferOffsetSec: playback!.bufferOffsetSec,
        bufferOffsetFrame: Math.round(playback!.bufferOffsetSec * SAMPLE_RATE),
        playbackRate: playback!.playbackRate,
    };
}

function expectFragmentMatchesUninterrupted(
    liveFragment: Clip,
    offlineFragment: Clip,
    referenceClip: Extract<Clip, { type: 'audio' }>,
    startBeat: number
) {
    expect(liveFragment.type).toBe('audio');
    expect(offlineFragment.type).toBe('audio');
    const liveSeek = firstSourceSeek(liveFragment as Extract<Clip, { type: 'audio' }>, startBeat);
    const offlineSeek = firstSourceSeek(offlineFragment as Extract<Clip, { type: 'audio' }>, startBeat);
    const referenceSeek = firstSourceSeek(referenceClip, startBeat);

    expect(liveSeek.playbackRate).toBe(referenceSeek.playbackRate);
    expect(offlineSeek.playbackRate).toBe(referenceSeek.playbackRate);
    expect(liveSeek.bufferOffsetSec).toBeCloseTo(referenceSeek.bufferOffsetSec, 9);
    expect(offlineSeek.bufferOffsetSec).toBeCloseTo(referenceSeek.bufferOffsetSec, 9);
    expect(liveSeek.bufferOffsetFrame).toBe(referenceSeek.bufferOffsetFrame);
    expect(offlineSeek.bufferOffsetFrame).toBe(referenceSeek.bufferOffsetFrame);
    expect(offlineSeek.bufferOffsetSec).toBeCloseTo(liveSeek.bufferOffsetSec, 9);
    expect(offlineSeek.bufferOffsetFrame).toBe(liveSeek.bufferOffsetFrame);
}

function resolveBoth(clip: Clip) {
    const live = resolveClipsWithComping('t1', [clip]);
    const offline = resolveTrackClipsWithComping('t1', [clip]);
    expect(live.length).toBe(offline.length);
    return { live, offline };
}

function findAt(clips: readonly Clip[], startBeat: number): Clip {
    const found = clips.find((clip) => Math.abs(clip.startBeat - startBeat) < 1e-6);
    expect(found).toBeDefined();
    return found!;
}

describe('stretched audio clip comping fragment seeks (#5146)', () => {
    describe('(a) legacy beat offset only', () => {
        const stretchConfigs = [
            { stretchMode: 'timestretch' as const, stretchRatio: 2 },
            { stretchMode: 'timestretch' as const, stretchRatio: 0.5 },
            { stretchMode: 'repitch' as const, stretchRatio: 1.5 },
        ];

        for (const tempoCase of tempoCases) {
            for (const config of stretchConfigs) {
                it(`matches base gaps before and after a region (${config.stretchMode} ${config.stretchRatio}, ${tempoCase.name})`, () => {
                    tempoMapStore.set({ changes: tempoCase.changes });
                    const clip = makeAudioClip({
                        audioOffsetBeats: 0.5,
                        stretchMode: config.stretchMode,
                        stretchRatio: config.stretchRatio,
                    });
                    const take: Take = {
                        id: 'take-1',
                        clipId: clip.id,
                        name: 'Take 1',
                        startBeat: 0,
                        endBeat: 12,
                        selected: true,
                    };
                    takeLaneStore.set(makeLane([take], [{ startBeat: 2, endBeat: 6, takeId: take.id }]));

                    const { live, offline } = resolveBoth(clip);
                    expect(live).toHaveLength(3);
                    expectFragmentMatchesUninterrupted(findAt(live, 0), findAt(offline, 0), clip, 0);
                    expectFragmentMatchesUninterrupted(findAt(live, 6), findAt(offline, 6), clip, 6);
                });

                it(`matches unplaced selected take starting mid-clip (${config.stretchMode} ${config.stretchRatio}, ${tempoCase.name})`, () => {
                    tempoMapStore.set({ changes: tempoCase.changes });
                    const clip = makeAudioClip({
                        audioOffsetBeats: 0.5,
                        stretchMode: config.stretchMode,
                        stretchRatio: config.stretchRatio,
                    });
                    const take: Take = {
                        id: 'take-1',
                        clipId: clip.id,
                        name: 'Take 1',
                        startBeat: 0,
                        endBeat: 12,
                        selected: true,
                    };
                    takeLaneStore.set(makeLane([take], [{ startBeat: 6, endBeat: 10, takeId: take.id }]));

                    const { live, offline } = resolveBoth(clip);
                    expect(live).toHaveLength(3);
                    expectFragmentMatchesUninterrupted(findAt(live, 6), findAt(offline, 6), clip, 6);
                });

                it(`matches legacy pass take starting mid-clip (${config.stretchMode} ${config.stretchRatio}, ${tempoCase.name})`, () => {
                    tempoMapStore.set({ changes: tempoCase.changes });
                    const clip = makeAudioClip({
                        audioOffsetBeats: 0.5,
                        stretchMode: config.stretchMode,
                        stretchRatio: config.stretchRatio,
                    });
                    const take: Take = {
                        id: 'take-pass',
                        clipId: clip.id,
                        name: 'Pass 2',
                        startBeat: 0,
                        endBeat: 12,
                        selected: true,
                        sourceOffsetBeats: 2,
                    };
                    const referenceClip = makeAudioClip({
                        audioOffsetBeats: 0.5 + 2,
                        stretchMode: config.stretchMode,
                        stretchRatio: config.stretchRatio,
                    });
                    takeLaneStore.set(makeLane([take], [{ startBeat: 6, endBeat: 10, takeId: take.id }]));

                    const { live, offline } = resolveBoth(clip);
                    expect(live).toHaveLength(3);
                    expectFragmentMatchesUninterrupted(findAt(live, 6), findAt(offline, 6), referenceClip, 6);
                });
            }
        }
    });

    describe('(b) physical source snapshot', () => {
        for (const tempoCase of tempoCases) {
            for (const stretchRatio of [2, 0.5]) {
                it(`matches base gap via clip audioOffsetSeconds and baseGapAudioSources tile (ratio ${stretchRatio}, ${tempoCase.name})`, () => {
                    tempoMapStore.set({ changes: tempoCase.changes });
                    const clip = makeAudioClip({
                        audioOffsetBeats: 0.5,
                        audioOffsetSeconds: 0.25,
                        audioUnwrappedOffsetSeconds: 0.25,
                        stretchMode: 'timestretch',
                        stretchRatio,
                    });
                    const tileSource = captureAudioSourceSnapshot(clip, clip.endBeat - clip.startBeat, 120)!;
                    expect(tileSource).not.toBeNull();
                    const take: Take = {
                        id: 'take-1',
                        clipId: clip.id,
                        name: 'Take 1',
                        startBeat: 0,
                        endBeat: 12,
                        selected: true,
                    };
                    takeLaneStore.set(
                        makeLane(
                            [take],
                            [{ startBeat: 2, endBeat: 5, takeId: take.id }],
                            [{ clipId: clip.id, startBeat: 5, endBeat: 8, audioSource: tileSource }]
                        )
                    );

                    const { live, offline } = resolveBoth(clip);
                    expectFragmentMatchesUninterrupted(findAt(live, 5), findAt(offline, 5), clip, 5);
                    expectFragmentMatchesUninterrupted(findAt(live, 8), findAt(offline, 8), clip, 8);
                });

                it(`matches selected take with region.audioSource snapshot (ratio ${stretchRatio}, ${tempoCase.name})`, () => {
                    tempoMapStore.set({ changes: tempoCase.changes });
                    const clip = makeAudioClip({
                        audioOffsetBeats: 0.5,
                        audioOffsetSeconds: 0.25,
                        audioUnwrappedOffsetSeconds: 0.25,
                        stretchMode: 'timestretch',
                        stretchRatio,
                    });
                    const regionSource = captureAudioSourceSnapshot(clip, clip.endBeat - clip.startBeat, 120)!;
                    expect(regionSource).not.toBeNull();
                    const take: Take = {
                        id: 'take-1',
                        clipId: clip.id,
                        name: 'Take 1',
                        startBeat: 0,
                        endBeat: 12,
                        selected: true,
                    };
                    takeLaneStore.set(
                        makeLane([take], [{ startBeat: 6, endBeat: 10, takeId: take.id, audioSource: regionSource }])
                    );

                    const { live, offline } = resolveBoth(clip);
                    expectFragmentMatchesUninterrupted(findAt(live, 6), findAt(offline, 6), clip, 6);
                });

                it(`matches canonical non-placed take without region.audioSource (sourceOffsetSeconds unset, ratio ${stretchRatio}, ${tempoCase.name})`, () => {
                    tempoMapStore.set({ changes: tempoCase.changes });
                    const clip = makeAudioClip({
                        audioOffsetBeats: 0.5,
                        audioOffsetSeconds: 0.25,
                        audioUnwrappedOffsetSeconds: 0.25,
                        stretchMode: 'timestretch',
                        stretchRatio,
                    });
                    const take: Take = {
                        id: 'take-canonical',
                        clipId: clip.id,
                        name: 'Canonical Take',
                        startBeat: 0,
                        endBeat: 12,
                        selected: true,
                    };
                    takeLaneStore.set(makeLane([take], [{ startBeat: 6, endBeat: 10, takeId: take.id }]));

                    const { live, offline } = resolveBoth(clip);
                    expect(live).toHaveLength(3);
                    expectFragmentMatchesUninterrupted(findAt(live, 6), findAt(offline, 6), clip, 6);
                });

                it(`matches canonical non-placed take without region.audioSource (sourceOffsetSeconds 0.4, ratio ${stretchRatio}, ${tempoCase.name})`, () => {
                    tempoMapStore.set({ changes: tempoCase.changes });
                    const clip = makeAudioClip({
                        audioOffsetBeats: 0.5,
                        audioOffsetSeconds: 0.25,
                        audioUnwrappedOffsetSeconds: 0.25,
                        stretchMode: 'timestretch',
                        stretchRatio,
                    });
                    const take: Take = {
                        id: 'take-canonical-offset',
                        clipId: clip.id,
                        name: 'Canonical Offset Take',
                        startBeat: 0,
                        endBeat: 12,
                        selected: true,
                        sourceOffsetSeconds: 0.4,
                    };
                    const referenceClip = makeAudioClip({
                        audioOffsetBeats: 0.5 + (0.4 * 120) / 60,
                        audioOffsetSeconds: 0.25 + 0.4,
                        audioUnwrappedOffsetSeconds: 0.25 + 0.4,
                        stretchMode: 'timestretch',
                        stretchRatio,
                    });
                    takeLaneStore.set(makeLane([take], [{ startBeat: 6, endBeat: 10, takeId: take.id }]));

                    const { live, offline } = resolveBoth(clip);
                    expect(live).toHaveLength(3);
                    expectFragmentMatchesUninterrupted(findAt(live, 6), findAt(offline, 6), referenceClip, 6);
                });
            }
        }
    });

    describe('(c) newly placed pass', () => {
        for (const tempoCase of tempoCases) {
            for (const stretchRatio of [2, 0.5]) {
                it(`matches placed pass with origin basis and surrounding base gaps (ratio ${stretchRatio}, ${tempoCase.name})`, () => {
                    tempoMapStore.set({ changes: tempoCase.changes });
                    const clip = makeAudioClip({
                        audioOffsetBeats: 0.5,
                        audioOffsetSeconds: 0.25,
                        audioUnwrappedOffsetSeconds: 0.25,
                        stretchMode: 'timestretch',
                        stretchRatio,
                    });
                    const passDepthSeconds = 2;
                    const take: Take = {
                        id: 'take-placed',
                        clipId: clip.id,
                        name: 'Placed Pass',
                        startBeat: 0,
                        endBeat: 12,
                        selected: true,
                        sourceOffsetBeats: 0,
                        passAnchorSeconds: 0.25,
                        passDepthSeconds,
                        passOriginBeat: 0,
                        passOriginSourceSeconds: 0.25,
                    };
                    const referenceClip = makeAudioClip({
                        audioOffsetBeats: (passDepthSeconds * 120) / 60,
                        audioOffsetSeconds: passDepthSeconds,
                        audioUnwrappedOffsetSeconds: passDepthSeconds,
                        stretchMode: 'timestretch',
                        stretchRatio,
                    });
                    takeLaneStore.set(makeLane([take], [{ startBeat: 6, endBeat: 9, takeId: take.id }]));

                    const { live, offline } = resolveBoth(clip);
                    expect(live).toHaveLength(3);
                    expectFragmentMatchesUninterrupted(findAt(live, 0), findAt(offline, 0), clip, 0);
                    expectFragmentMatchesUninterrupted(findAt(live, 6), findAt(offline, 6), referenceClip, 6);
                    expectFragmentMatchesUninterrupted(findAt(live, 9), findAt(offline, 9), clip, 9);
                });

                it(`matches legacy placed pass without origin basis and surrounding base gaps (ratio ${stretchRatio}, ${tempoCase.name})`, () => {
                    tempoMapStore.set({ changes: tempoCase.changes });
                    const clip = makeAudioClip({
                        audioOffsetBeats: 0.5,
                        stretchMode: 'timestretch',
                        stretchRatio,
                    });
                    const passDepthSeconds = 2;
                    const take: Take = {
                        id: 'take-legacy-placed',
                        clipId: clip.id,
                        name: 'Legacy Placed Pass',
                        startBeat: 0,
                        endBeat: 12,
                        selected: true,
                        sourceOffsetBeats: 0,
                        passAnchorSeconds: 0.25,
                        passDepthSeconds,
                    };
                    const referenceClip = makeAudioClip({
                        audioOffsetBeats: (passDepthSeconds * 120) / 60,
                        stretchMode: 'timestretch',
                        stretchRatio,
                    });
                    takeLaneStore.set(makeLane([take], [{ startBeat: 6, endBeat: 9, takeId: take.id }]));

                    const { live, offline } = resolveBoth(clip);
                    expect(live).toHaveLength(3);
                    expectFragmentMatchesUninterrupted(findAt(live, 0), findAt(offline, 0), clip, 0);
                    expectFragmentMatchesUninterrupted(findAt(live, 6), findAt(offline, 6), referenceClip, 6);
                    expectFragmentMatchesUninterrupted(findAt(live, 9), findAt(offline, 9), clip, 9);
                });
            }
        }
    });

    describe('controls and boundaries', () => {
        it('ignores stretchRatio when stretchMode is off across base gaps, legacy takes, and canonical takes', () => {
            tempoMapStore.set({ changes: CHANGING_TEMPO });
            const legacyClip = makeAudioClip({
                audioOffsetBeats: 0.5,
                stretchMode: 'off',
                stretchRatio: 2,
            });
            const legacyTake: Take = {
                id: 'take-legacy-off',
                clipId: legacyClip.id,
                name: 'Legacy Off',
                startBeat: 0,
                endBeat: 12,
                selected: true,
                sourceOffsetBeats: 2,
            };
            const legacyRef = makeAudioClip({
                audioOffsetBeats: 2.5,
                stretchMode: 'off',
                stretchRatio: 2,
            });
            takeLaneStore.set(makeLane([legacyTake], [{ startBeat: 6, endBeat: 9, takeId: legacyTake.id }]));
            const legacyResolved = resolveBoth(legacyClip);
            expect(legacyResolved.live).toHaveLength(3);
            expectFragmentMatchesUninterrupted(
                findAt(legacyResolved.live, 0),
                findAt(legacyResolved.offline, 0),
                legacyClip,
                0
            );
            expectFragmentMatchesUninterrupted(
                findAt(legacyResolved.live, 6),
                findAt(legacyResolved.offline, 6),
                legacyRef,
                6
            );
            expectFragmentMatchesUninterrupted(
                findAt(legacyResolved.live, 9),
                findAt(legacyResolved.offline, 9),
                legacyClip,
                9
            );

            const canonicalClip = makeAudioClip({
                id: 'clip-canonical-off',
                audioOffsetBeats: 0.5,
                audioOffsetSeconds: 0.25,
                audioUnwrappedOffsetSeconds: 0.25,
                stretchMode: 'off',
                stretchRatio: 2,
            });
            const canonicalTake: Take = {
                id: 'take-canonical-off',
                clipId: canonicalClip.id,
                name: 'Canonical Off',
                startBeat: 0,
                endBeat: 12,
                selected: true,
                sourceOffsetSeconds: 0.4,
            };
            const canonicalRef = makeAudioClip({
                id: 'clip-canonical-off',
                audioOffsetBeats: 0.5 + 0.8,
                audioOffsetSeconds: 0.65,
                audioUnwrappedOffsetSeconds: 0.65,
                stretchMode: 'off',
                stretchRatio: 2,
            });
            takeLaneStore.set(makeLane([canonicalTake], [{ startBeat: 6, endBeat: 9, takeId: canonicalTake.id }]));
            const canonicalResolved = resolveBoth(canonicalClip);
            expectFragmentMatchesUninterrupted(
                findAt(canonicalResolved.live, 6),
                findAt(canonicalResolved.offline, 6),
                canonicalRef,
                6
            );
        });

        for (const rawRatio of [200, 0.001]) {
            it(`clamps out-of-range stretchRatio ${rawRatio} through boundStretchRatio`, () => {
                tempoMapStore.set({ changes: CHANGING_TEMPO });
                const bounded = boundStretchRatio(rawRatio);
                const clip = makeAudioClip({
                    audioOffsetBeats: 0.5,
                    stretchMode: 'timestretch',
                    stretchRatio: rawRatio,
                });
                const referenceClip = makeAudioClip({
                    audioOffsetBeats: 0.5,
                    stretchMode: 'timestretch',
                    stretchRatio: bounded,
                });
                const take: Take = {
                    id: 'take-clamp',
                    clipId: clip.id,
                    name: 'Clamped Take',
                    startBeat: 0,
                    endBeat: 12,
                    selected: true,
                };
                takeLaneStore.set(makeLane([take], [{ startBeat: 6, endBeat: 9, takeId: take.id }]));

                const { live, offline } = resolveBoth(clip);
                expect(live).toHaveLength(3);
                expectFragmentMatchesUninterrupted(findAt(live, 6), findAt(offline, 6), referenceClip, 6);
                expectFragmentMatchesUninterrupted(findAt(live, 9), findAt(offline, 9), referenceClip, 9);
            });
        }

        it('matches trailing base gap on a looped legacy beat-only stretched clip', () => {
            tempoMapStore.set({ changes: FLAT_TEMPO });
            const clip = makeAudioClip({
                startBeat: 0,
                endBeat: 12,
                loopEnabled: true,
                loopLength: 4,
                loopOriginBeat: 0,
                stretchMode: 'timestretch',
                stretchRatio: 2,
            });
            const take: Take = {
                id: 'take-loop-legacy',
                clipId: clip.id,
                name: 'Take 1',
                startBeat: 0,
                endBeat: 12,
                selected: true,
                sourceOffsetBeats: 4,
            };
            takeLaneStore.set(makeLane([take], [{ startBeat: 1, endBeat: 11, takeId: take.id }]));

            const { live, offline } = resolveBoth(clip);
            expectFragmentMatchesUninterrupted(findAt(live, 11), findAt(offline, 11), clip, 11);
            expect(firstSourceSeek(findAt(live, 11) as Extract<Clip, { type: 'audio' }>, 11).bufferOffsetFrame).toBe(
                144000
            );
            expect(firstSourceSeek(findAt(offline, 11) as Extract<Clip, { type: 'audio' }>, 11).bufferOffsetFrame).toBe(
                144000
            );
        });

        it('leaves MIDI clip offsets unscaled when stretchMode and stretchRatio are present', () => {
            tempoMapStore.set({ changes: CHANGING_TEMPO });
            const clip = makeMidiClip({
                stretchMode: 'timestretch',
                stretchRatio: 2,
            });
            const take: Take = {
                id: 'take-midi',
                clipId: clip.id,
                name: 'MIDI Take',
                startBeat: 0,
                endBeat: 12,
                selected: true,
                sourceOffsetBeats: 1,
            };
            takeLaneStore.set(makeLane([take], [{ startBeat: 6, endBeat: 9, takeId: take.id }]));

            const { live, offline } = resolveBoth(clip);
            const liveTake = findAt(live, 6) as Extract<Clip, { type: 'midi' }>;
            const offlineTake = findAt(offline, 6) as Extract<Clip, { type: 'midi' }>;
            const liveGap = findAt(live, 9) as Extract<Clip, { type: 'midi' }>;
            const offlineGap = findAt(offline, 9) as Extract<Clip, { type: 'midi' }>;

            expect(liveTake.midiOffsetBeats).toBe(0.5 + 1 + 6);
            expect(offlineTake.midiOffsetBeats).toBe(0.5 + 1 + 6);
            expect(liveGap.midiOffsetBeats).toBe(0.5 + 9);
            expect(offlineGap.midiOffsetBeats).toBe(0.5 + 9);
        });
    });
});
