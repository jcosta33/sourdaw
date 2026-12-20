import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { automationStore } from '#/modules/Automation/stores';
import { defaultStepRecordState, midiStore, stepRecordStore } from '#/modules/MIDI/stores';
import { serializeMidiStateForClips } from '#/modules/MIDI/useCases';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { seedStretchMode, seedWarpEnabled, seedWarpMarker } from '../../../__tests__/warpStateSeed';
import { handleRestoreClipGlueState } from '../../../handlers/clip/handleRestoreClipGlueState';
import { isGeneratedMidiStateCurrent } from '../../../handlers/isGeneratedMidiStateCurrent';
import { type Clip } from '../../../models/Track';
import { __resetGainEnvelopesForTest, getEnvelope, setEnvelope } from '../../../stores/gainEnvelopeStore';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { removeWarpState, setWarpState, warpStates } from '../../../stores/warpStates';
import { duplicateClipCore } from '../../clip/duplicateClipCore';
import { getGlueEligibleClipPairs } from '../getGlueEligibleClipPairs';
import { glueClips } from '../glueClips';
import { hasClipGlueDependencies } from '../hasClipGlueDependencies';
import { prepareClipGlue } from '../prepareClipGlue';
import { restoreClipGlueState } from '../restoreClipGlueState';

type AutomationLane = NonNullable<typeof automationStore.value>['lanes'][number];
type AutomationLanePoints = AutomationLane['points'];

/** One clip-scoped lane, with absolute-beat points, on the given source clip. */
function clipAutomationLane(
    laneId: string,
    clipId: string,
    parameterId: string,
    points: AutomationLanePoints
): AutomationLane {
    return {
        id: laneId,
        trackId: 'track-midi',
        clipId,
        parameterId,
        parameterName: parameterId,
        points,
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        minValue: 0,
        maxValue: 1,
    };
}

function setClipAutomationLanes(lanes: readonly AutomationLane[]): void {
    automationStore.set({ lanes: [...lanes] });
}

describe('glueClips MIDI state integration', () => {
    beforeEach(() => {
        const first = ClipDummy.create({
            id: 'clip-a',
            trackId: 'track-midi',
            type: 'midi',
            startBeat: 8,
            endBeat: 12,
            midiOffsetBeats: 2,
        });
        const second = ClipDummy.create({
            id: 'clip-b',
            trackId: 'track-midi',
            type: 'midi',
            startBeat: 12,
            endBeat: 16,
            midiOffsetBeats: 1,
        });
        const track = TrackDummy.create({ id: 'track-midi', kind: 'midi', clips: [first, second] });
        trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
        midiStore.set({
            notesByClipId: {
                'clip-a': [
                    { id: 'note-a', pitch: 60, startBeat: 3, duration: 1, velocity: 100 },
                    { id: 'note-a-cropped', pitch: 62, startBeat: 1, duration: 2, velocity: 100 },
                    { id: 'note-a-hidden', pitch: 63, startBeat: 7, duration: 1, velocity: 100 },
                ],
                'clip-b': [{ id: 'note-b', pitch: 64, startBeat: 2, duration: 1, velocity: 100 }],
            },
            ccByClipId: {
                'clip-a': [
                    { id: 'cc-a-closing-lift', controller: 64, value: 0, beat: 6, channel: 0 },
                    { id: 'cc-a-closing-mod', controller: 1, value: 0.75, beat: 6, channel: 0 },
                    { id: 'cc-a-hidden', controller: 1, value: 0.25, beat: 7, channel: 0 },
                ],
                'clip-b': [{ id: 'cc-b', controller: 1, value: 0.5, beat: 2, channel: 0 }],
            },
            pitchBendByClipId: {
                'clip-a': [{ id: 'bend-a-hidden', value: 800, beat: 6, channel: 0 }],
                'clip-b': [{ id: 'bend-b', value: 2048, beat: 3, channel: 0 }],
            },
        });
        automationStore.set({ lanes: [] });
        takeLaneStore.set({ lanes: [] });
        stepRecordStore.set(null);
        __resetGainEnvelopesForTest();
        warpStates.clear();
    });

    afterEach(() => {
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        automationStore.set({ lanes: [] });
        takeLaneStore.set({ lanes: [] });
        stepRecordStore.set(null);
        __resetGainEnvelopesForTest();
        warpStates.clear();
    });

    it('projects only adjacent plain source pairs without hidden clip dependencies', () => {
        expect(getGlueEligibleClipPairs()).toEqual([['clip-a', 'clip-b']]);

        trackStore.set({
            ...trackStore.value!,
            tracks: trackStore.value!.tracks.map((track) => ({
                ...track,
                clips: track.clips.map((clip) =>
                    clip.id === 'clip-a' ? { ...clip, stretchMode: 'timestretch' as const } : clip
                ),
            })),
        });
        expect(getGlueEligibleClipPairs()).toEqual([]);

        trackStore.set({
            ...trackStore.value!,
            tracks: trackStore.value!.tracks.map((track) => ({
                ...track,
                clips: track.clips.map((clip) =>
                    clip.id === 'clip-a' ? { ...clip, stretchMode: 'off' as const } : clip
                ),
            })),
        });
        // A source's gain envelope no longer disqualifies the pair: it migrates
        // onto the glued clip rather than blocking the glue (ledger #2108).
        setEnvelope('clip-a', { clipId: 'clip-a', points: [], enabled: true });
        expect(getGlueEligibleClipPairs()).toEqual([['clip-a', 'clip-b']]);
    });

    describe('on a track that created an alternative and switched back', () => {
        // Switching back leaves the active alternative's stored copy mirroring the main row.
        const setSwitchedBackTrack = (input: { activeStored: Clip[]; inactiveStored?: Clip[] }) => {
            const track = trackStore.value!.tracks[0]!;
            trackStore.set({
                ...trackStore.value!,
                tracks: [
                    {
                        ...track,
                        activeAlternativeId: 'alt-1',
                        alternatives: [
                            { id: 'alt-1', name: 'Alternative 1', clips: input.activeStored },
                            { id: 'alt-2', name: 'Alternative 2', clips: input.inactiveStored ?? [] },
                        ],
                    },
                ],
            });
        };

        it('still projects the adjacent pair, whose ids the stale mirror repeats', () => {
            setSwitchedBackTrack({ activeStored: trackStore.value!.tracks[0]!.clips });

            expect(getGlueEligibleClipPairs()).toEqual([['clip-a', 'clip-b']]);
        });

        it('does not let a child clip deleted from the main row block the glue from the stale mirror', () => {
            const deletedChild = ClipDummy.create({
                id: 'clip-deleted-child',
                trackId: 'track-midi',
                type: 'midi',
                parentClipId: 'clip-a',
            });
            setSwitchedBackTrack({ activeStored: [...trackStore.value!.tracks[0]!.clips, deletedChild] });

            expect(hasClipGlueDependencies(['clip-a', 'clip-b'])).toBe(false);
        });

        it('still refuses a pair whose id an inactive alternative holds, and a child kept there', () => {
            const clips = trackStore.value!.tracks[0]!.clips;
            setSwitchedBackTrack({ activeStored: clips, inactiveStored: [clips[0]!] });
            expect(getGlueEligibleClipPairs()).toEqual([]);

            const parkedChild = ClipDummy.create({
                id: 'clip-parked-child',
                trackId: 'track-midi',
                type: 'midi',
                parentClipId: 'clip-a',
            });
            setSwitchedBackTrack({ activeStored: clips, inactiveStored: [parkedChild] });
            expect(hasClipGlueDependencies(['clip-a', 'clip-b'])).toBe(true);
        });
    });

    it('projects an adjacent source pair across an unrelated overlapping clip', () => {
        const overlapping = ClipDummy.create({
            id: 'clip-overlap',
            trackId: 'track-midi',
            type: 'midi',
            startBeat: 9,
            endBeat: 10,
        });
        trackStore.set({
            ...trackStore.value!,
            tracks: trackStore.value!.tracks.map((track) => ({
                ...track,
                clips: [track.clips[0]!, overlapping, track.clips[1]!],
            })),
        });

        expect(getGlueEligibleClipPairs()).toContainEqual(['clip-a', 'clip-b']);
    });

    it('does not advertise a pair whose MIDI rows cannot be glued', () => {
        midiStore.set({
            ...midiStore.value!,
            notesByClipId: {
                ...midiStore.value!.notesByClipId,
                'clip-b': [{ id: 'note-a', pitch: 64, startBeat: 2, duration: 1, velocity: 100 }],
            },
        });

        expect(getGlueEligibleClipPairs()).toEqual([]);
        expect(glueClips(['clip-a', 'clip-b'])).toBe(false);
    });

    it('does not advertise clips whose declared owner disagrees with their containing track', () => {
        trackStore.set({
            ...trackStore.value!,
            tracks: trackStore.value!.tracks.map((track) => ({
                ...track,
                clips: track.clips.map((clip) => (clip.id === 'clip-a' ? { ...clip, trackId: 'track-other' } : clip)),
            })),
        });

        expect(getGlueEligibleClipPairs()).toEqual([]);
        expect(glueClips(['clip-a', 'clip-b'])).toBe(false);
    });

    it.each(['alternative', 'ghost'] as const)(
        'does not advertise or glue a source id duplicated in a hidden %s clip',
        (hiddenLocation) => {
            const source = structuredClone(trackStore.value!.tracks[0]!.clips[0]!);
            const tracks = trackStore.value!.tracks.map((track) => {
                if (hiddenLocation !== 'alternative') {
                    return track;
                }
                return {
                    ...track,
                    alternatives: [...track.alternatives, { id: 'alt-hidden', name: 'Hidden', clips: [source] }],
                };
            });
            const ghostClips =
                hiddenLocation === 'ghost'
                    ? [
                          {
                              ...source,
                              isGhost: true,
                          },
                      ]
                    : [];
            trackStore.set({ ...trackStore.value!, tracks, ghostClips });
            const originalState = structuredClone(trackStore.value);

            expect(getGlueEligibleClipPairs()).toEqual([]);
            expect(glueClips(['clip-a', 'clip-b'])).toBe(false);
            expect(trackStore.value).toEqual(originalState);
        }
    );

    it('does not advertise or glue a source targeted by active step recording', () => {
        stepRecordStore.set({
            ...defaultStepRecordState,
            active: true,
            clipId: 'clip-a',
            activeNotes: new Set<number>(),
        });
        const originalTracks = structuredClone(trackStore.value!.tracks);
        const originalMidi = structuredClone(midiStore.value);

        expect(getGlueEligibleClipPairs()).toEqual([]);
        expect(glueClips(['clip-a', 'clip-b'])).toBe(false);
        expect(trackStore.value!.tracks).toEqual(originalTracks);
        expect(midiStore.value).toEqual(originalMidi);
    });

    it('does not glue into a generated target id used by active step recording', () => {
        const targetClipId = 'clip-generated-target';
        stepRecordStore.set({
            ...defaultStepRecordState,
            active: true,
            clipId: targetClipId,
            activeNotes: new Set<number>(),
        });
        const originalTracks = structuredClone(trackStore.value!.tracks);
        const originalMidi = structuredClone(midiStore.value);

        expect(glueClips(['clip-a', 'clip-b'], targetClipId)).toBe(false);
        expect(trackStore.value!.tracks).toEqual(originalTracks);
        expect(midiStore.value).toEqual(originalMidi);
    });

    it('rebases every source MIDI event into the glued clip local timeline', () => {
        expect(glueClips(['clip-a', 'clip-b'])).toBe(true);

        const glued = trackStore.value!.tracks[0]!.clips[0]!;
        expect(glued).toMatchObject({ startBeat: 8, endBeat: 16, type: 'midi' });
        expect(midiStore.value!.notesByClipId[glued.id]).toMatchObject([
            { id: 'note-a-cropped', startBeat: 0, duration: 1 },
            { id: 'note-a', startBeat: 1 },
            { id: 'note-b', startBeat: 5 },
        ]);
        const gluedCCRows = midiStore.value!.ccByClipId[glued.id];
        // Only the pedal lift on clip A's closing line is kept: a mod-wheel row there is not a release.
        expect(gluedCCRows).toMatchObject([
            { id: 'cc-a-closing-lift', beat: 4 },
            { id: 'cc-b', beat: 5 },
        ]);
        expect(gluedCCRows).toHaveLength(2);
        expect(midiStore.value!.pitchBendByClipId[glued.id]).toMatchObject([{ id: 'bend-b', beat: 6 }]);
        expect(midiStore.value!.migratedAbsoluteNoteClipIds).toEqual([glued.id]);
    });

    it('migrates a source clip automation lane onto the glued clip instead of refusing or retiring it (regression #2108)', () => {
        setClipAutomationLanes([
            clipAutomationLane('lane-clip-a-gain', 'clip-a', 'gain', [
                { id: 'point-a', beat: 9, value: 0.5, curve: 'linear', tension: 0.5 },
            ]),
        ]);

        expect(glueClips(['clip-a', 'clip-b'])).toBe(true);

        const glued = trackStore.value!.tracks[0]!.clips[0]!;
        // Points are absolute timeline beats and the glued clip spans the
        // union of the source windows, so re-keying the lane preserves
        // playback exactly. Retiring it would silence automation that played
        // a moment earlier.
        expect(automationStore.value!.lanes).toHaveLength(1);
        expect(automationStore.value!.lanes[0]).toMatchObject({
            clipId: glued.id,
            parameterId: 'gain',
            points: [{ id: 'point-a', beat: 9, value: 0.5, curve: 'linear', tension: 0.5 }],
        });
        expect(automationStore.value!.lanes[0]!.id).not.toBe('lane-clip-a-gain');
        expect(midiStore.value!.notesByClipId).not.toHaveProperty('clip-a');
        expect(midiStore.value!.notesByClipId).toHaveProperty(glued.id);
    });

    it('merges two sources automating the same parameter into one lane on the glued clip (regression #2108)', () => {
        setClipAutomationLanes([
            clipAutomationLane('lane-a-gain', 'clip-a', 'gain', [
                { id: 'point-a', beat: 9, value: 0.25, curve: 'linear', tension: 0 },
            ]),
            clipAutomationLane('lane-b-gain', 'clip-b', 'gain', [
                { id: 'point-b', beat: 13, value: 0.75, curve: 'linear', tension: 0 },
            ]),
            clipAutomationLane('lane-b-pan', 'clip-b', 'pan', [
                { id: 'point-c', beat: 14, value: 0.5, curve: 'linear', tension: 0 },
            ]),
        ]);

        expect(glueClips(['clip-a', 'clip-b'])).toBe(true);

        const glued = trackStore.value!.tracks[0]!.clips[0]!;
        const lanes = automationStore.value!.lanes;
        expect(lanes).toHaveLength(2);
        expect(lanes.every((lane) => lane.clipId === glued.id)).toBe(true);
        // The source windows are disjoint, so the two gain lanes interleave
        // into one without conflict.
        expect(lanes.find((lane) => lane.parameterId === 'gain')!.points).toEqual([
            { id: 'point-a', beat: 9, value: 0.25, curve: 'linear', tension: 0 },
            { id: 'point-b', beat: 13, value: 0.75, curve: 'linear', tension: 0 },
        ]);
        expect(lanes.find((lane) => lane.parameterId === 'pan')!.points).toEqual([
            { id: 'point-c', beat: 14, value: 0.5, curve: 'linear', tension: 0 },
        ]);
    });

    it('migrates the FIRST source clip gain envelope onto the glued clip (regression #2108)', () => {
        // clip-a starts at beat 8, clip-b at beat 12 — clip-a sorts first.
        const gainEnvelope = { clipId: 'clip-a', enabled: true, points: [{ id: 'p1', beatOffset: 0, gainDb: -6 }] };
        setEnvelope('clip-a', gainEnvelope);

        expect(glueClips(['clip-a', 'clip-b'])).toBe(true);

        const glued = trackStore.value!.tracks[0]!.clips[0]!;
        expect(getEnvelope('clip-a')).toBeUndefined();
        expect(getEnvelope(glued.id)).toEqual({ ...gainEnvelope, clipId: glued.id });
    });

    it('retires the SECOND source clip gain envelope and warp state instead of migrating them (regression #2108)', () => {
        setEnvelope('clip-b', { clipId: 'clip-b', enabled: true, points: [{ id: 'p1', beatOffset: 0, gainDb: -3 }] });
        setWarpState('clip-b', {
            enabled: true,
            markers: [{ id: 'm1', originalBeat: 0, warpedBeat: 0 }],
            stretchMode: 'wsola',
            originalTempo: 120,
        });

        expect(glueClips(['clip-a', 'clip-b'])).toBe(true);

        const glued = trackStore.value!.tracks[0]!.clips[0]!;
        expect(getEnvelope('clip-b')).toBeUndefined();
        expect(warpStates.has('clip-b')).toBe(false);
        // Only the first source migrates its satellites — the glued clip must
        // not inherit the second source's envelope or warp state.
        expect(getEnvelope(glued.id)).toBeUndefined();
        expect(warpStates.has(glued.id)).toBe(false);
    });

    it('refuses glue while an active comp region depends on a source clip take', () => {
        takeLaneStore.set({
            lanes: [
                {
                    id: 'lane-track-midi',
                    trackId: 'track-midi',
                    takes: [
                        {
                            id: 'take-clip-a',
                            clipId: 'clip-a',
                            name: 'Take A',
                            startBeat: 8,
                            endBeat: 12,
                            selected: true,
                        },
                    ],
                    activeCompRegions: [{ startBeat: 8, endBeat: 12, takeId: 'take-clip-a' }],
                },
            ],
        });
        const previousTakeLanes = structuredClone(takeLaneStore.value);

        expect(glueClips(['clip-a', 'clip-b'])).toBe(false);

        expect(trackStore.value!.tracks[0]!.clips).toMatchObject([{ id: 'clip-a' }, { id: 'clip-b' }]);
        expect(midiStore.value!.notesByClipId).toHaveProperty('clip-a');
        expect(midiStore.value!.notesByClipId).toHaveProperty('clip-b');
        expect(takeLaneStore.value).toEqual(previousTakeLanes);
    });

    it('preserves an unrelated take lane while gluing the selected clips', () => {
        takeLaneStore.set({
            lanes: [
                {
                    id: 'lane-unrelated',
                    trackId: 'track-unrelated',
                    takes: [
                        {
                            id: 'take-unrelated',
                            clipId: 'clip-unrelated',
                            name: 'Unrelated take',
                            startBeat: 20,
                            endBeat: 24,
                            selected: true,
                        },
                    ],
                    activeCompRegions: [{ startBeat: 20, endBeat: 24, takeId: 'take-unrelated' }],
                },
            ],
        });
        const previousTakeLanes = structuredClone(takeLaneStore.value);

        expect(glueClips(['clip-a', 'clip-b'])).toBe(true);

        expect(trackStore.value!.tracks[0]!.clips).toHaveLength(1);
        expect(takeLaneStore.value).toEqual(previousTakeLanes);
    });

    it('refuses glue when another clip is linked to a source', () => {
        const linked = ClipDummy.create({
            id: 'clip-linked',
            trackId: 'track-child',
            type: 'midi',
            parentClipId: 'clip-a',
            isLinkedInstance: true,
        });
        trackStore.set({
            ...trackStore.value!,
            tracks: [
                ...trackStore.value!.tracks,
                TrackDummy.create({ id: 'track-child', kind: 'midi', clips: [linked] }),
            ],
        });

        expect(glueClips(['clip-a', 'clip-b'])).toBe(false);

        expect(trackStore.value!.tracks[0]!.clips).toMatchObject([{ id: 'clip-a' }, { id: 'clip-b' }]);
        expect(trackStore.value!.tracks[1]!.clips).toMatchObject([{ id: 'clip-linked', parentClipId: 'clip-a' }]);
    });

    it('refuses glue when a ghost clip is linked to a source', () => {
        const ghost = ClipDummy.create({
            id: 'clip-ghost',
            trackId: 'track-midi',
            type: 'midi',
            parentClipId: 'clip-a',
            isGhost: true,
        });
        trackStore.set({ ...trackStore.value!, ghostClips: [ghost] });

        expect(glueClips(['clip-a', 'clip-b'])).toBe(false);

        expect(trackStore.value!.tracks[0]!.clips).toMatchObject([{ id: 'clip-a' }, { id: 'clip-b' }]);
        expect(trackStore.value!.ghostClips).toMatchObject([{ id: 'clip-ghost', parentClipId: 'clip-a' }]);
    });

    it('keeps a duplicated MIDI clip glue-eligible (regression: spurious default warp entry blocked gluing)', () => {
        // Duplicate clip-b immediately after itself so the copy is adjacent to
        // an existing plain MIDI clip and would be a valid glue candidate on
        // its own merits. Neither clip-b nor its copy ever had warp markers.
        expect(
            duplicateClipCore({
                clipId: 'clip-b',
                targetClipId: 'clip-b-copy',
                computeStartBeat: () => 16,
            })
        ).toBe(true);

        // `hasClipGlueDependencies` (clipEditing/hasClipGlueDependencies.ts)
        // must not treat the duplicate as carrying warp state it never had.
        expect(hasClipGlueDependencies(['clip-b-copy'])).toBe(false);

        // And the production surface the UI uses to offer gluing must list the
        // duplicate as a real candidate, not silently drop it forever.
        expect(getGlueEligibleClipPairs()).toEqual([
            ['clip-a', 'clip-b'],
            ['clip-b', 'clip-b-copy'],
        ]);
    });

    it('does not count a clip whose warp state was written but is content-identical to default as carrying satellite state', () => {
        // The store's own writer leaves the clip's warp state value-identical to
        // `defaultWarpState`: the clip has no prior entry, and `repitch` is already
        // `defaultWarpState.stretchMode`, so `setWarpState` stores nothing.
        seedStretchMode('clip-a', 'repitch');
        expect(warpStates.has('clip-a')).toBe(false);

        // `hasClipGlueDependencies` must not block gluing a clip whose only
        // warp write was a semantic no-op stored as absent.
        expect(hasClipGlueDependencies(['clip-a'])).toBe(false);
        expect(getGlueEligibleClipPairs()).toEqual([['clip-a', 'clip-b']]);

        // `isGeneratedMidiStateCurrent`'s undo guard must still admit the clip:
        // an exact entity/MIDI match with no *real* satellite state is current.
        const clip = trackStore.value!.tracks[0]!.clips.find((candidate) => candidate.id === 'clip-a')!;
        expect(
            isGeneratedMidiStateCurrent({
                entityId: 'clip-a',
                entityType: 'clip',
                guard: {
                    entityJson: JSON.stringify(clip),
                    midiByClipIdJson: serializeMidiStateForClips(['clip-a']),
                },
            })
        ).toBe(true);
    });

    it('still counts a clip with a real warp marker, enabled warp, or a non-default stretch mode as a stale generated-MIDI guard (regression #2108: gluing itself migrates rather than blocks on this state)', () => {
        const clip = trackStore.value!.tracks[0]!.clips.find((candidate) => candidate.id === 'clip-a')!;
        // `clip` itself never changes across these cases — only the warp store
        // does — so the same guard is reused for every sub-case.
        const guard = { entityJson: JSON.stringify(clip), midiByClipIdJson: serializeMidiStateForClips(['clip-a']) };
        const isCurrent = () => isGeneratedMidiStateCurrent({ entityId: 'clip-a', entityType: 'clip', guard });

        // `hasClipGlueDependencies` deliberately does not check any of these —
        // gluing migrates the first source's warp state onto the glued clip
        // and retires the rest (ledger #2108), so their presence never blocks
        // the glue. `isGeneratedMidiStateCurrent` guards a different question
        // (is a previously generated MIDI snapshot still fresh) and keeps
        // treating real warp state as disqualifying it.
        seedWarpMarker('clip-a', 1);
        expect(isCurrent()).toBe(false);
        removeWarpState('clip-a');

        seedWarpEnabled('clip-a');
        expect(isCurrent()).toBe(false);
        removeWarpState('clip-a');

        seedStretchMode('clip-a', 'phase-vocoder');
        expect(isCurrent()).toBe(false);
    });

    it('sweeps the consumed source clips warp state when a glue with a content-default entry commits', () => {
        // `repitch` is `defaultWarpState.stretchMode`, so this is exactly the regression
        // scenario above — a semantic no-op stored as absent, which the content-aware gate
        // still lets through.
        seedStretchMode('clip-a', 'repitch');
        expect(warpStates.has('clip-a')).toBe(false);

        expect(glueClips(['clip-a', 'clip-b'])).toBe(true);

        // Both consumed source clip ids must be gone from the map — a stale
        // entry keyed to a retired clip id can never re-attach (ids are never
        // reused) but it still has to be swept, not left to leak forever.
        expect(warpStates.has('clip-a')).toBe(false);
        expect(warpStates.has('clip-b')).toBe(false);
    });

    it('migrates and restores a source clip warp entry through a full apply/undo/redo round trip', () => {
        // Genuinely non-default on purpose: `readClipSatelliteEntry` reports a
        // content-default warp entry as no satellite, so a fixture written with
        // `defaultWarpState.stretchMode` would plan no migration at all and
        // every `warpStates.has` assertion below would pass or fail for reasons
        // unrelated to the round trip this test names.
        seedStretchMode('clip-a', 'phase-vocoder');
        const plan = prepareClipGlue({ clipIds: ['clip-a', 'clip-b'] });
        expect(plan).not.toBeNull();
        const { previous, next, targetClipId: gluedId } = plan!;

        // Apply: clip-a is the first (earliest-start) source, so its warp
        // entry migrates onto the glued clip; clip-b had none to retire.
        expect(restoreClipGlueState({ expected: previous, replacement: next })).toBe(true);
        expect(warpStates.has('clip-a')).toBe(false);
        expect(warpStates.has('clip-b')).toBe(false);
        expect(warpStates.has(gluedId)).toBe(true);

        // Undo: `restoreClipGlueState` validates the live satellite state for
        // every id the plan touches against the snapshot it captured BEFORE
        // writing anything (see its own docstring) — so it moves the glued
        // clip's migrated entry back onto clip-a and clears the glued id,
        // reproducing exactly what `previous` recorded.
        expect(restoreClipGlueState({ expected: next, replacement: previous })).toBe(true);
        expect(warpStates.has(gluedId)).toBe(false);
        expect(warpStates.has('clip-a')).toBe(true);
        expect(warpStates.has('clip-b')).toBe(false);

        // Redo reuses the very `previous`/`next` objects from the original
        // `prepareClipGlue` call (never a freshly recomputed snapshot — see
        // `handleGlueClips.describe`), and the live state undo just restored
        // matches `previous` exactly, so redo migrates clip-a's entry onto
        // the glued clip again.
        expect(restoreClipGlueState({ expected: previous, replacement: next })).toBe(true);
        expect(warpStates.has(gluedId)).toBe(true);
        expect(warpStates.has('clip-a')).toBe(false);
        expect(warpStates.has('clip-b')).toBe(false);
    });

    it('rejects rather than clobbers a satellite-tracked id that drifted from the captured plan (regression #2108)', () => {
        seedStretchMode('clip-a', 'phase-vocoder');
        const plan = prepareClipGlue({ clipIds: ['clip-a', 'clip-b'] });
        expect(plan).not.toBeNull();
        const { previous, next, targetClipId: gluedId } = plan!;
        expect(restoreClipGlueState({ expected: previous, replacement: next })).toBe(true);

        // A write to a retired source id out of band (never possible through
        // the app — the clip is gone from the track — but exactly what a
        // stale plan replayed after further edits would look like) leaves
        // the live satellite state disagreeing with what `next` captured.
        setWarpState('clip-a', { enabled: true, markers: [], stretchMode: 'repitch', originalTempo: null });

        // The guard must refuse rather than silently overwrite that entry —
        // `prepareClipSatelliteStateRestore` validates every store this call
        // touches before writing any of them, and rejecting here is what
        // keeps a stale undo from clobbering unrelated live state.
        expect(restoreClipGlueState({ expected: next, replacement: previous })).toBe(false);
        expect(warpStates.has(gluedId)).toBe(true);
        expect(warpStates.has('clip-a')).toBe(true);

        // Not clobbering is only half of it. What the rejection COSTS decides
        // whether the glue is still undoable: `executeAppAction` answers
        // `no-write` by aborting and returning normally, which `executeUndo`
        // reads as success and `undoImpl` answers by moving the entry off
        // `past` — the two source clips would be gone with no entry left to
        // retry. Only `conflict` throws `AppActionConflictError`, which is the
        // one outcome that keeps the entry on the stack.
        expect(
            handleRestoreClipGlueState.execute({
                type: 'restoreClipGlueState',
                payload: { expected: next, replacement: previous },
            })
        ).toEqual({ status: 'conflict' });
    });
    it('places glued head note, head CC, carried CC and prior closing lift on exact owner start 0.05 with midiOffsetBeats 0.2', () => {
        const first = ClipDummy.create({
            id: 'clip-a',
            trackId: 'track-midi',
            type: 'midi',
            startBeat: 0,
            endBeat: 0.05,
            midiOffsetBeats: 0,
        });
        const second = ClipDummy.create({
            id: 'clip-b',
            trackId: 'track-midi',
            type: 'midi',
            startBeat: 0.05,
            endBeat: 1,
            midiOffsetBeats: 0.2,
        });
        const track = TrackDummy.create({ id: 'track-midi', kind: 'midi', clips: [first, second] });
        trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
        midiStore.set({
            notesByClipId: {
                'clip-b': [{ id: 'head-note', pitch: 60, startBeat: 0.2, duration: 0.5, velocity: 100 }],
            },
            ccByClipId: {
                'clip-a': [{ id: 'lift-a', controller: 64, value: 0, beat: 0.05, channel: 0 }],
                'clip-b': [
                    { id: 'carried-cc', controller: 64, value: 127, beat: 0.1, channel: 0 },
                    { id: 'head-cc', controller: 1, value: 64, beat: 0.2, channel: 0 },
                ],
            },
            pitchBendByClipId: {},
        });

        expect(glueClips(['clip-a', 'clip-b'])).toBe(true);

        const gluedClipId = trackStore.value!.tracks[0]!.clips[0]!.id;
        expect(midiStore.value!.notesByClipId[gluedClipId]?.map((n) => [n.id, n.startBeat])).toEqual([
            ['head-note', 0.05],
        ]);
        expect(midiStore.value!.ccByClipId[gluedClipId]?.map((cc) => [cc.id, cc.beat])).toEqual([
            ['lift-a', 0.05],
            ['carried-cc', 0.05],
            ['head-cc', 0.05],
        ]);
    });
});
