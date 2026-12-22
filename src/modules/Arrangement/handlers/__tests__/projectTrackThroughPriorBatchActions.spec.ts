import { describe, expect, it } from 'vitest';

import { dbToGain, gainToDb } from '#/utils/audioLevelLaw';
import { type AppAction } from '#/utils/handlerContract';

import { type Clip, type Track, createTrack } from '../../models/Track';
import { clampTrackGain } from '../../useCases/setTrackGainPan/clampTrackGain';
import { projectTrackThroughPriorBatchActions } from '../projectTrackThroughPriorBatchActions';

function clip(id: string, trackId: string): Clip {
    return {
        id,
        trackId,
        name: id,
        startBeat: 0,
        endBeat: 4,
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: 'oklch(0.5 0.1 200)',
        locked: false,
        muted: false,
    };
}

function trackWithClips(id: string, clipIds: readonly string[]): Track {
    return { ...createTrack({ id, kind: 'midi', name: id }), clips: clipIds.map((clipId) => clip(clipId, id)) };
}

function discardClip(clipId: string): AppAction {
    return {
        type: 'discardDuplicatedClip',
        payload: { clipId, generatedMidiStateGuard: { entityJson: '', midiByClipIdJson: '{}' } },
    };
}

const laterAction: AppAction = {
    type: 'addClip',
    payload: { trackId: 'track-1', name: 'Later', startBeat: 8, endBeat: 12 },
};

function projectFor(track: Track, actions: readonly AppAction[]): Track {
    return projectTrackThroughPriorBatchActions(track, {
        actions: [...actions, laterAction],
        actionIndex: actions.length,
    });
}

describe('projectTrackThroughPriorBatchActions', () => {
    it('plans numeric device values using the same clamp and deletion law as the actual writer', () => {
        const track: Track = {
            ...createTrack({ id: 'track-1', kind: 'midi', name: 'Owner', withoutDefaultDevice: true }),
            devices: [
                {
                    id: 'synth',
                    type: 'fermenter',
                    name: 'Synth',
                    bypassed: false,
                    parameterValues: { filterCutoff: 600, filterModel: 0, unrelated: 7 },
                },
            ],
        };
        const planned = projectFor(track, [
            { type: 'setDeviceParameter', payload: { deviceId: 'synth', paramId: 'filterCutoff', value: -100 } },
            {
                type: 'setDeviceParameter',
                payload: { deviceId: 'synth', paramId: 'filterModel', value: 0, deleteParameter: true },
            },
        ]);
        expect(planned.devices[0]?.parameterValues).toEqual({ filterCutoff: 20, unrelated: 7 });
        expect(Object.hasOwn(planned.devices[0]?.parameterValues ?? {}, 'filterModel')).toBe(false);
        expect(track.devices[0]?.parameterValues).toEqual({ filterCutoff: 600, filterModel: 0, unrelated: 7 });
    });

    it('retains catalog defaults and exact restored native snapshot presence through the factored device rules', () => {
        const track = { ...trackWithClips('track-1', []), devices: [] };
        const added = projectFor(track, [
            { type: 'addDevice', payload: { trackId: 'track-1', deviceType: 'fermenter', deviceId: 'new-synth' } },
        ]);
        expect(added.devices[0]).toMatchObject({
            id: 'new-synth',
            type: 'fermenter',
            parameterValues: { filterCutoff: 5000 },
        });
        const snapshot = {
            id: 'restored',
            type: 'native-test',
            name: 'My alias',
            bypassed: true,
            parameterValues: { gain: 0.3 },
            externalPluginId: '',
            externalInstanceId: '',
            externalStateChunk: '',
            deviceState: { version: 1, data: { routing: [0.2, 0.8] } },
        };
        const restored = projectFor(track, [
            {
                type: 'restoreDevice',
                payload: { trackId: 'track-1', deviceIndex: 0, deviceSnapshot: snapshot, expectedDeviceIds: [] },
            },
        ]);
        expect(restored.devices[0]).toEqual(snapshot);
        expect(restored.devices[0]?.deviceState).not.toBe(snapshot.deviceState);
        expect(Object.hasOwn(restored.devices[0] ?? {}, 'externalStateChunk')).toBe(true);
        expect(track.devices).toEqual([]);
    });

    it('removes a clip an earlier discardDuplicatedClip compensated and keeps the rest', () => {
        // A later action in the same batch must plan against the clips that will actually exist by
        // the time it runs, so a compensated creation has to disappear from the projection.
        const projected = projectFor(trackWithClips('track-1', ['clip-a', 'clip-b']), [discardClip('clip-a')]);

        expect(projected.clips.map((candidate) => candidate.id)).toEqual(['clip-b']);
    });

    it('removes every clip discarded earlier in the batch', () => {
        const projected = projectFor(trackWithClips('track-1', ['clip-a', 'clip-b', 'clip-c']), [
            discardClip('clip-a'),
            discardClip('clip-c'),
        ]);

        expect(projected.clips.map((candidate) => candidate.id)).toEqual(['clip-b']);
    });

    it('leaves a track that never held the discarded clip untouched', () => {
        const other = trackWithClips('track-2', ['clip-x', 'clip-y']);

        const projected = projectFor(other, [discardClip('clip-a')]);

        expect(projected.clips).toEqual(other.clips);
    });

    it('reads the discard as pending only while it precedes the action being planned', () => {
        const track = trackWithClips('track-1', ['clip-a', 'clip-b']);
        const discard = discardClip('clip-a');

        const beforeTheDiscard = projectTrackThroughPriorBatchActions(track, {
            actions: [laterAction, discard],
            actionIndex: 0,
        });

        expect(beforeTheDiscard.clips.map((candidate) => candidate.id)).toEqual(['clip-a', 'clip-b']);
    });

    it('projects onto a copy rather than the live track it was handed', () => {
        const track = trackWithClips('track-1', ['clip-a', 'clip-b']);

        projectFor(track, [discardClip('clip-a')]);

        expect(track.clips.map((candidate) => candidate.id)).toEqual(['clip-a', 'clip-b']);
    });

    it('compounds two setClipGain actions in the same batch against the projected clip', () => {
        // The second action's `deltaDb` must measure from what the first one left
        // the clip at, not from the clip's live gain before the batch began.
        const track = trackWithClips('track-1', ['clip-a']);

        const projected = projectFor(track, [
            { type: 'setClipGain', payload: { clipId: 'clip-a', gainDb: -10 } },
            { type: 'setClipGain', payload: { clipId: 'clip-a', deltaDb: 3 } },
        ]);

        expect(projected.clips.find((candidate) => candidate.id === 'clip-a')?.gain).toBeCloseTo(dbToGain(-7), 5);
    });

    it('compounds two setTrackGain actions in the same batch against the clamped projected gain', () => {
        // The writer clamps a resolved gain on write, so the projection must clamp
        // it too: an unclamped `gain: 3` would plan the second action's `deltaDb`
        // against a figure the store could never actually hold.
        const track = { ...trackWithClips('track-1', []), gain: 0.8 };

        const projected = projectFor(track, [
            { type: 'setTrackGain', payload: { trackId: 'track-1', gain: 3, expectedGain: track.gain } },
            { type: 'setTrackGain', payload: { trackId: 'track-1', deltaDb: -6, expectedGain: clampTrackGain(3) } },
        ]);

        const clamped = clampTrackGain(3);
        expect(clamped).not.toBeCloseTo(3, 5);
        expect(projected.gain).toBeCloseTo(dbToGain(gainToDb(clamped) - 6), 6);
    });

    it('projects the exact earlier automation mode for later expected-state validation', () => {
        const track = trackWithClips('track-1', []);

        const projected = projectFor(track, [
            { type: 'setAutomationMode', payload: { trackId: track.id, mode: 'touch' } },
        ]);

        expect(projected.automationMode).toBe('touch');
        expect(track.automationMode).toBe('read');
    });

    it('plans a later batch action against a Bacteria factory patch after a snapshot sibling moved', () => {
        const routed = { sourceId: 'macro1', targetParam: 'band0_gain', amount: 0.4, bipolar: false };
        const nextRoute = { sourceId: 'lfo1', targetParam: 'mix', amount: 0.7, bipolar: true };
        const beforeSnapshots = [{ id: 'A', name: 'A', paramValues: { mix: 0.2 } }];
        const movedSnapshots = [{ id: 'A', name: 'A', paramValues: { mix: 0.9 } }];
        const track: Track = {
            ...trackWithClips('track-1', []),
            devices: [
                {
                    id: 'bacteria',
                    type: 'bacteria',
                    name: 'Bacteria',
                    bypassed: false,
                    parameterValues: { band2_bitDepth: 4, bitDepth: 11 },
                    deviceState: { version: 1, data: { modAssignments: [routed], snapshots: movedSnapshots } },
                },
            ],
        };
        const factory = {
            type: 'setBacteriaFactoryPatch',
            payload: {
                trackId: 'track-1',
                deviceId: 'bacteria',
                deviceIds: ['bacteria'],
                label: 'Load Bitcrush Cascade',
                before: {
                    name: 'Bitcrush Cascade',
                    deviceState: { version: 1, data: { modAssignments: [routed], snapshots: beforeSnapshots } },
                    parameterValues: { band2_bitDepth: 4 },
                },
                after: {
                    name: 'Init',
                    deviceState: { version: 1, data: { modAssignments: [nextRoute], snapshots: beforeSnapshots } },
                    parameterValues: { band2_bitDepth: null },
                },
                deviceStateDataKeys: ['modAssignments'],
            },
        } satisfies AppAction;

        const projected = projectFor(track, [factory]);

        expect(projected.devices[0]?.parameterValues).toEqual({ bitDepth: 11 });
        expect(projected.devices[0]?.deviceState).toEqual({
            version: 1,
            data: { modAssignments: [nextRoute], snapshots: movedSnapshots },
        });
        expect(track.devices[0]?.parameterValues).toHaveProperty('band2_bitDepth', 4);
    });
});
