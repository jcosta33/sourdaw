import { isDeepStrictEqual } from 'node:util';

import { describe, expect, it } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type ClipAutomationLaneSnapshot } from '../../../events/arrangementClipStateSnapshots';
import { changesTempoByActionType } from '../../../models/ChangesTempoByActionType';
import { projectClipAction } from '../projectClipAction';
import { projectClipReplayPrefix } from '../projectClipReplayPrefix';

const allActionTypes = Object.keys(changesTempoByActionType);

// The empty-payload (`{}`) census detects entries observable without a matching
// `clipId` or `trackId`. Clip-field edits (`setClipGain`), track removal (`removeTrack`),
// and track-routing actions (`setTrackOutput`, `addSend`, `removeSend`, `setSend`) require
// target IDs and are asserted directly with discriminating payloads below.
const projectingActionTypes = [
    'discardDuplicatedClip',
    'duplicateClipAt',
    'relinkClipAudioSources',
    'removeClip',
    'restoreClip',
    'restoreClipSplitState',
    'restoreTempoEdit',
    'restoreTrack',
    'setTempo',
    'splitClip',
];

const start = projectClipReplayPrefix([], {
    tracks: [
        TrackDummy.create({
            id: 'track',
            clips: [
                ClipDummy.create({ id: 'a', trackId: 'track', startBeat: 0, endBeat: 4 }),
                ClipDummy.create({ id: 'b', trackId: 'track', startBeat: 4, endBeat: 8 }),
            ],
        }),
    ],
    takeLanes: [],
    automationLanes: [],
    clock: { tempo: 120, changes: [] },
});

function emptyPayloadAction(type: string): AppAction {
    // Payloads differ per arm of the union; the wire form is untyped, so JSON.parse needs no cast.
    return JSON.parse(`{"type":"${type}","payload":{}}`);
}

function projectsAsKeepState(type: string): boolean {
    if (!start) {
        throw new Error('the fixture prefix must project');
    }
    try {
        return isDeepStrictEqual(projectClipAction(start, emptyPayloadAction(type), ['track']), start);
    } catch {
        return false;
    }
}

describe('projectClipAction', () => {
    it('projects every empty-payload-observable geometry and source action type as non-keepState', () => {
        const notKeepState = allActionTypes.filter((type) => !projectsAsKeepState(type));

        expect(notKeepState.toSorted()).toEqual(projectingActionTypes);
    });

    it('leaves fixture state unchanged for empty payloads outside the empty-payload-observable set', () => {
        const keepState = allActionTypes.filter((type) => !projectingActionTypes.includes(type));

        expect(keepState.length).toBeGreaterThan(projectingActionTypes.length);
        expect(keepState.filter((type) => !projectsAsKeepState(type))).toEqual([]);
    });

    it('projects setClipGain onto the target clip across state.clips and state.tracks', () => {
        if (!start) {
            throw new Error('the fixture prefix must project');
        }
        const projected = projectClipAction(
            start,
            { type: 'setClipGain', payload: { clipId: 'a', gain: 0.4, expectedGain: 1 } },
            ['track']
        );

        const projectedClip = projected?.clips.find((owner) => owner.clip.id === 'a')?.clip;
        expect(projectedClip && 'gain' in projectedClip ? projectedClip.gain : undefined).toBe(0.4);
        expect(projected?.tracks?.[0]?.clips.find((clip) => clip.id === 'a')?.gain).toBe(0.4);
    });

    it('projects setMidiOutput, clearMidiOutput, and restoreMidiOutput routing prefixes', () => {
        if (!start) {
            throw new Error('the fixture prefix must project');
        }
        const routed = projectClipAction(
            start,
            { type: 'setMidiOutput', payload: { trackId: 'track', destinationTrackId: 'destination' } },
            ['track']
        );
        expect(routed?.tracks?.[0]?.midiOutputTrackId).toBe('destination');
        if (!routed) {
            throw new Error('the MIDI output prefix must project');
        }
        const cleared = projectClipAction(routed, { type: 'clearMidiOutput', payload: { trackId: 'track' } }, [
            'track',
        ]);
        expect(cleared?.tracks?.[0]?.midiOutputTrackId).toBeNull();
        if (!cleared) {
            throw new Error('the MIDI output clear prefix must project');
        }
        const restored = projectClipAction(
            cleared,
            {
                type: 'restoreMidiOutput',
                payload: { trackId: 'track', expected: null, replacement: 'destination' },
            },
            ['track']
        );
        expect(restored?.tracks?.[0]?.midiOutputTrackId).toBe('destination');
    });

    it('keeps a recorded no-loopChange end trim unchanged through the replay prefix', () => {
        const initial = {
            tracks: [
                TrackDummy.create({
                    id: 'track',
                    clips: [
                        ClipDummy.create({
                            id: 'looped',
                            trackId: 'track',
                            startBeat: 0,
                            endBeat: 4,
                            loopEnabled: true,
                        }),
                    ],
                }),
            ],
            takeLanes: [],
            automationLanes: [],
            clock: { tempo: 120, changes: [] },
        };
        const action = { type: 'trimClipEnd', payload: { clipId: 'looped', newEndBeat: 8 } } as const;

        const fresh = projectClipReplayPrefix([action], initial);
        const replayed = projectClipReplayPrefix([action], initial, { replaysRecordedHistory: true });
        const replayedClip = replayed?.clips.find((owner) => owner.clip.id === 'looped')?.clip;

        expect(fresh?.clips.find((owner) => owner.clip.id === 'looped')?.clip).toMatchObject({
            endBeat: 8,
            loopLength: 4,
            loopOriginBeat: 0,
        });
        expect(replayedClip).toMatchObject({ endBeat: 8, loopEnabled: true });
        expect(Object.hasOwn(replayedClip ?? {}, 'loopLength')).toBe(false);
        expect(Object.hasOwn(replayedClip ?? {}, 'loopOriginBeat')).toBe(false);
    });

    it('projects restoreTrack with tracks, clips, routing patches, automation lanes, and take lanes', () => {
        if (!start) {
            throw new Error('the fixture prefix must project');
        }
        const restoredClip = ClipDummy.create({ id: 'restored-clip', trackId: 'track-2', startBeat: 2, endBeat: 6 });
        const restoredTrack = TrackDummy.create({ id: 'track-2', name: 'Track 2', clips: [restoredClip] });
        const restoredLane: ClipAutomationLaneSnapshot = {
            id: 'lane-2',
            trackId: 'track-2',
            clipId: restoredClip.id,
            parameterId: 'gain',
            parameterName: 'Gain',
            points: [],
            objects: [],
            visible: true,
            enabled: true,
            collapsed: false,
            minValue: 0,
            maxValue: 1,
        };
        const restoredTakeLane = {
            id: 'take-lane-2',
            trackId: 'track-2',
            takes: [
                { id: 'take-2', clipId: restoredClip.id, name: 'Take 2', startBeat: 2, endBeat: 6, selected: true },
            ],
            activeCompRegions: [],
        };
        const restoreTrack: Extract<AppAction, { type: 'restoreTrack' }> = {
            type: 'restoreTrack',
            payload: {
                trackId: restoredTrack.id,
                trackSnapshot: restoredTrack,
                trackName: restoredTrack.name,
                trackKind: restoredTrack.kind,
                trackGain: restoredTrack.gain,
                trackParentId: restoredTrack.parentId,
                trackIndex: 1,
                wasSelected: false,
                routingPatches: [
                    {
                        trackId: 'track',
                        expected: { midiOutputTrackId: null, outputId: 'master', sends: [] },
                        replacement: { midiOutputTrackId: null, outputId: 'track-2', sends: [] },
                    },
                ],
                automationLaneSnapshots: [restoredLane],
                clipSatellites: [],
                midiNotesByClipId: {},
                midiCcByClipId: {},
                midiPitchBendByClipId: {},
                takeLaneSnapshots: [restoredTakeLane],
                sidechainRouteSnapshots: [],
                ownedModulatorSnapshots: [],
                incomingModulationMappingSnapshots: [],
            },
        };

        const projected = projectClipAction(start, restoreTrack, ['track']);

        expect(projected?.tracks?.map((track) => track.id)).toEqual(['track', 'track-2']);
        expect(projected?.tracks?.[0]?.outputId).toBe('track-2');
        expect(projected?.clips.map((owner) => owner.clip.id)).toEqual(['a', 'b', 'restored-clip']);
        expect(projected?.lanes).toEqual([restoredLane]);
        expect(projected?.takeLanes).toEqual([restoredTakeLane]);
    });

    it('refuses restoreTrack when the track or any held clip collides with live state', () => {
        if (!start) {
            throw new Error('the fixture prefix must project');
        }
        const collidingTrack = TrackDummy.create({
            id: 'track-2',
            name: 'Track 2',
            clips: [ClipDummy.create({ id: 'a', trackId: 'track-2', startBeat: 0, endBeat: 4 })],
        });
        const basePayload = {
            trackId: collidingTrack.id,
            trackSnapshot: collidingTrack,
            trackName: collidingTrack.name,
            trackKind: collidingTrack.kind,
            trackGain: collidingTrack.gain,
            trackParentId: collidingTrack.parentId,
            trackIndex: 1,
            wasSelected: false,
            routingPatches: [],
            automationLaneSnapshots: [],
            clipSatellites: [],
            midiNotesByClipId: {},
            midiCcByClipId: {},
            midiPitchBendByClipId: {},
            takeLaneSnapshots: [],
            sidechainRouteSnapshots: [],
            ownedModulatorSnapshots: [],
            incomingModulationMappingSnapshots: [],
        };

        expect(projectClipAction(start, { type: 'restoreTrack', payload: basePayload }, ['track'])).toBeNull();
        expect(
            projectClipAction(
                start,
                {
                    type: 'restoreTrack',
                    payload: {
                        ...basePayload,
                        trackId: 'track',
                        trackSnapshot: TrackDummy.create({ id: 'track' }),
                    },
                },
                ['track']
            )
        ).toBeNull();
    });

    it('projects a preceding setTrackOutput so restoreTrack matches its surviving-track routingPatches', () => {
        const survivingTrack = TrackDummy.create({ id: 'track', outputId: 'hw_out', clips: [] });
        const restoredTrack = TrackDummy.create({ id: 'track-2', name: 'Track 2', clips: [] });
        const prefixStart = projectClipReplayPrefix([], {
            tracks: [survivingTrack],
            takeLanes: [],
            automationLanes: [],
            clock: { tempo: 120, changes: [] },
        });
        if (!prefixStart) {
            throw new Error('the fixture prefix must project');
        }
        const setOutput: AppAction = {
            type: 'setTrackOutput',
            payload: { trackId: 'track', outputId: 'master', expectedOutputId: 'hw_out' },
        };
        const restoreTrack: AppAction = {
            type: 'restoreTrack',
            payload: {
                trackId: restoredTrack.id,
                trackSnapshot: restoredTrack,
                trackName: restoredTrack.name,
                trackKind: restoredTrack.kind,
                trackGain: restoredTrack.gain,
                trackParentId: restoredTrack.parentId,
                trackIndex: 1,
                wasSelected: false,
                routingPatches: [
                    {
                        trackId: 'track',
                        expected: { midiOutputTrackId: null, outputId: 'master', sends: [] },
                        replacement: { midiOutputTrackId: null, outputId: 'track-2', sends: [] },
                    },
                ],
                automationLaneSnapshots: [],
                clipSatellites: [],
                midiNotesByClipId: {},
                midiCcByClipId: {},
                midiPitchBendByClipId: {},
                takeLaneSnapshots: [],
                sidechainRouteSnapshots: [],
                ownedModulatorSnapshots: [],
                incomingModulationMappingSnapshots: [],
            },
        };

        const projected = projectClipReplayPrefix([setOutput, restoreTrack], {
            tracks: [survivingTrack],
            takeLanes: [],
            automationLanes: [],
            clock: { tempo: 120, changes: [] },
        });

        expect(projected?.tracks?.map((track) => track.id)).toEqual(['track', 'track-2']);
        expect(projected?.tracks?.[0]?.outputId).toBe('track-2');
    });

    it('projects removeTrack by reconciling surviving routing and dropping the track, its clips, and its lanes', () => {
        const bus = TrackDummy.create({
            id: 'bus-1',
            kind: 'bus',
            outputId: 'hw_out',
            clips: [ClipDummy.create({ id: 'bus-clip', trackId: 'bus-1', startBeat: 0, endBeat: 4 })],
        });
        const survivor = TrackDummy.create({
            id: 'survivor',
            outputId: 'bus-1',
            sends: [{ busId: 'bus-1', level: 0.4, preFader: false }],
            clips: [ClipDummy.create({ id: 'keep-clip', trackId: 'survivor', startBeat: 0, endBeat: 4 })],
        });
        const busLane: ClipAutomationLaneSnapshot = {
            id: 'lane-bus',
            trackId: 'bus-1',
            clipId: 'bus-clip',
            parameterId: 'gain',
            parameterName: 'Gain',
            points: [],
            objects: [],
            visible: true,
            enabled: true,
            collapsed: false,
            minValue: 0,
            maxValue: 1,
        };
        const survivorLane: ClipAutomationLaneSnapshot = {
            ...busLane,
            id: 'lane-survivor',
            trackId: 'survivor',
            clipId: 'keep-clip',
        };
        const prefix = projectClipReplayPrefix([], {
            tracks: [survivor, bus],
            takeLanes: [
                { id: 'take-bus', trackId: 'bus-1', takes: [], activeCompRegions: [] },
                { id: 'take-survivor', trackId: 'survivor', takes: [], activeCompRegions: [] },
            ],
            automationLanes: [busLane, survivorLane],
            clock: { tempo: 120, changes: [] },
        });
        if (!prefix) {
            throw new Error('the fixture prefix must project');
        }

        const projected = projectClipAction(prefix, { type: 'removeTrack', payload: { trackId: 'bus-1' } }, [
            'survivor',
            'bus-1',
        ]);

        expect(projected?.tracks?.map((track) => track.id)).toEqual(['survivor']);
        expect(projected?.tracks?.[0]?.outputId).toBe('hw_out');
        expect(projected?.tracks?.[0]?.sends).toEqual([]);
        expect(projected?.clips.map((owner) => owner.clip.id)).toEqual(['keep-clip']);
        expect(projected?.lanes.map((lane) => lane.id)).toEqual(['lane-survivor']);
        expect(projected?.takeLanes.map((lane) => lane.id)).toEqual(['take-survivor']);
    });

    it('projects restoreTrack and removeTrack onto clips, lanes, and takeLanes when state.tracks is null', () => {
        if (!start) {
            throw new Error('the fixture prefix must project');
        }
        const nullTrackState = {
            ...start,
            tracks: null,
            takeLanes: [{ id: 'take-track', trackId: 'track', takes: [], activeCompRegions: [] }],
        };
        const restoredClip = ClipDummy.create({ id: 'restored-clip', trackId: 'track-2', startBeat: 2, endBeat: 6 });
        const restoredTrack = TrackDummy.create({ id: 'track-2', name: 'Track 2', clips: [restoredClip] });
        const restoredLane: ClipAutomationLaneSnapshot = {
            id: 'lane-2',
            trackId: 'track-2',
            clipId: restoredClip.id,
            parameterId: 'gain',
            parameterName: 'Gain',
            points: [],
            objects: [],
            visible: true,
            enabled: true,
            collapsed: false,
            minValue: 0,
            maxValue: 1,
        };
        const restoredTakeLane = {
            id: 'take-lane-2',
            trackId: 'track-2',
            takes: [
                { id: 'take-2', clipId: restoredClip.id, name: 'Take 2', startBeat: 2, endBeat: 6, selected: true },
            ],
            activeCompRegions: [],
        };
        const restoreTrack: Extract<AppAction, { type: 'restoreTrack' }> = {
            type: 'restoreTrack',
            payload: {
                trackId: restoredTrack.id,
                trackSnapshot: restoredTrack,
                trackName: restoredTrack.name,
                trackKind: restoredTrack.kind,
                trackGain: restoredTrack.gain,
                trackParentId: restoredTrack.parentId,
                trackIndex: 1,
                wasSelected: false,
                routingPatches: [
                    {
                        trackId: 'track',
                        expected: { midiOutputTrackId: null, outputId: 'master', sends: [] },
                        replacement: { midiOutputTrackId: null, outputId: 'track-2', sends: [] },
                    },
                ],
                automationLaneSnapshots: [restoredLane],
                clipSatellites: [],
                midiNotesByClipId: {},
                midiCcByClipId: {},
                midiPitchBendByClipId: {},
                takeLaneSnapshots: [restoredTakeLane],
                sidechainRouteSnapshots: [],
                ownedModulatorSnapshots: [],
                incomingModulationMappingSnapshots: [],
            },
        };

        const restored = projectClipAction(nullTrackState, restoreTrack, ['track']);
        expect(restored?.tracks).toBeNull();
        expect(restored?.clips.map((owner) => owner.clip.id)).toEqual(['a', 'b', 'restored-clip']);
        expect(restored?.lanes).toEqual([restoredLane]);
        expect(restored?.takeLanes.map((lane) => lane.id)).toEqual(['take-track', 'take-lane-2']);

        const duplicateTrack = projectClipAction(
            nullTrackState,
            {
                type: 'restoreTrack',
                payload: {
                    ...restoreTrack.payload,
                    trackId: 'track',
                    trackSnapshot: TrackDummy.create({ id: 'track' }),
                    automationLaneSnapshots: [],
                    takeLaneSnapshots: [],
                },
            },
            ['track']
        );
        expect(duplicateTrack).toBeNull();

        const collidingClipTrack = TrackDummy.create({
            id: 'track-3',
            clips: [ClipDummy.create({ id: 'a', trackId: 'track-3', startBeat: 0, endBeat: 4 })],
        });
        const collidingClip = projectClipAction(
            nullTrackState,
            {
                type: 'restoreTrack',
                payload: {
                    ...restoreTrack.payload,
                    trackId: 'track-3',
                    trackSnapshot: collidingClipTrack,
                    automationLaneSnapshots: [],
                    takeLaneSnapshots: [],
                },
            },
            ['track']
        );
        expect(collidingClip).toBeNull();

        if (!restored) {
            throw new Error('Expected null-tracks restoreTrack projection to succeed');
        }
        const removed = projectClipAction(restored, { type: 'removeTrack', payload: { trackId: 'track-2' } }, [
            'track',
            'track-2',
        ]);
        expect(removed?.tracks).toBeNull();
        expect(removed?.clips.map((owner) => owner.clip.id)).toEqual(['a', 'b']);
        expect(removed?.lanes).toEqual([]);
        expect(removed?.takeLanes.map((lane) => lane.id)).toEqual(['take-track']);

        const untouched = projectClipAction(restored, { type: 'removeTrack', payload: { trackId: 'missing' } }, [
            'track',
            'track-2',
        ]);
        expect(untouched).toEqual(restored);
    });

    it('projects addSend onto the target track and leaves null-tracks or non-matching tracks unchanged', () => {
        if (!start) {
            throw new Error('the fixture prefix must project');
        }
        const action: AppAction = {
            type: 'addSend',
            payload: { trackId: 'track', busId: 'bus-1', level: 0.5, preFader: true },
        };
        const projected = projectClipAction(start, action, ['track']);
        expect(projected?.tracks?.find((track) => track.id === 'track')?.sends).toEqual([
            { busId: 'bus-1', level: 0.5, preFader: true },
        ]);

        const nullTrackState = { ...start, tracks: null };
        expect(projectClipAction(nullTrackState, action, ['track'])).toEqual(nullTrackState);
        expect(
            projectClipAction(
                start,
                { type: 'addSend', payload: { trackId: 'missing', busId: 'bus-1', level: 0.5, preFader: true } },
                ['track']
            )
        ).toEqual(start);
    });

    it('projects setSend onto the target track send and leaves null-tracks or non-matching tracks unchanged', () => {
        const startWithSend = projectClipReplayPrefix([], {
            tracks: [
                TrackDummy.create({
                    id: 'track',
                    sends: [{ busId: 'bus-1', level: 0.5, preFader: false }],
                }),
            ],
            takeLanes: [],
            automationLanes: [],
            clock: { tempo: 120, changes: [] },
        });
        if (!startWithSend) {
            throw new Error('the send fixture prefix must project');
        }
        const action: AppAction = {
            type: 'setSend',
            payload: { trackId: 'track', busId: 'bus-1', level: 0.75, preFader: true },
        };
        const projected = projectClipAction(startWithSend, action, ['track']);
        expect(projected?.tracks?.find((track) => track.id === 'track')?.sends).toEqual([
            { busId: 'bus-1', level: 0.75, preFader: true },
        ]);

        const nullTrackState = { ...startWithSend, tracks: null };
        expect(projectClipAction(nullTrackState, action, ['track'])).toEqual(nullTrackState);
        expect(
            projectClipAction(
                startWithSend,
                { type: 'setSend', payload: { trackId: 'missing', busId: 'bus-1', level: 0.75, preFader: true } },
                ['track']
            )
        ).toEqual(startWithSend);
    });

    it('projects removeSend on the target track and leaves null-tracks or non-matching tracks unchanged', () => {
        const startWithSends = projectClipReplayPrefix([], {
            tracks: [
                TrackDummy.create({
                    id: 'track',
                    sends: [
                        { busId: 'bus-1', level: 0.5, preFader: false },
                        { busId: 'bus-2', level: 0.25, preFader: true },
                    ],
                }),
            ],
            takeLanes: [],
            automationLanes: [],
            clock: { tempo: 120, changes: [] },
        });
        if (!startWithSends) {
            throw new Error('the sends fixture prefix must project');
        }
        const action: AppAction = {
            type: 'removeSend',
            payload: { trackId: 'track', busId: 'bus-1' },
        };
        const projected = projectClipAction(startWithSends, action, ['track']);
        expect(projected?.tracks?.find((track) => track.id === 'track')?.sends).toEqual([
            { busId: 'bus-2', level: 0.25, preFader: true },
        ]);

        const nullTrackState = { ...startWithSends, tracks: null };
        expect(projectClipAction(nullTrackState, action, ['track'])).toEqual(nullTrackState);
        expect(
            projectClipAction(startWithSends, { type: 'removeSend', payload: { trackId: 'missing', busId: 'bus-1' } }, [
                'track',
            ])
        ).toEqual(startWithSends);
    });
});
