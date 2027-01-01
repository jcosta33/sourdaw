import { describe, expect, it } from 'vitest';

import { type ProjectContext } from '../../models/ProjectContext';
import { getPlannedActionAffectedIds } from '../getPlannedActionAffectedIds';
import { getPlannedActionAffectedIdsWithOwners } from '../getPlannedActionAffectedIdsWithOwners';

describe('getPlannedActionAffectedIdsWithOwners', () => {
    const context = {
        tempo: 120,
        timeSignature: [4, 4],
        isPlaying: false,
        isRecording: false,
        isLooping: false,
        loopStart: 0,
        loopEnd: 16,
        punchInEnabled: false,
        punchInBeat: 0,
        punchOutBeat: 16,
        metronomeEnabled: false,
        metronomeVolume: 0.5,
        masterGain: 0.8,
        tracks: [
            {
                id: 'track-a',
                name: 'A',
                kind: 'audio',
                muted: false,
                soloed: false,
                soloSafe: false,
                armed: false,
                gain: 0.8,
                pan: 0,
                automationMode: 'read',
                clipCount: 0,
                deviceCount: 1,
                clips: [],
                devices: [{ id: 'device-1', type: 'eq', bypassed: false }],
            },
        ],
        selectedTrackId: null,
        selectedClipId: null,
        selectedClipIds: [],
        activeView: 'mix',
        playheadPosition: 0,
    } satisfies ProjectContext;

    it('names the track that owns the existing device a parameter write targets', () => {
        const action = {
            type: 'setDeviceParameter',
            payload: { deviceId: 'device-1', paramId: 'gain', value: 1 },
        } as const;

        expect(getPlannedActionAffectedIds(action)).not.toContain('track-a');
        expect(getPlannedActionAffectedIdsWithOwners(action, context)).toEqual(
            expect.arrayContaining(['device-1', 'track-a'])
        );
    });

    it('names no track for a device the project does not hold', () => {
        expect(
            getPlannedActionAffectedIdsWithOwners(
                { type: 'setDeviceParameter', payload: { deviceId: 'device-unknown', paramId: 'gain', value: 1 } },
                context
            )
        ).not.toContain('track-a');
    });

    it('still names the track an addDevice targets', () => {
        expect(
            getPlannedActionAffectedIdsWithOwners(
                { type: 'addDevice', payload: { trackId: 'track-a', deviceType: 'eq', deviceId: 'device-new' } },
                context
            )
        ).toEqual(['track-a', 'device-new']);
    });

    it('includes all tracks when an adjustment layer has an empty affectedTrackIds list', () => {
        const layerContext: ProjectContext = {
            ...context,
            tracks: [
                ...context.tracks,
                {
                    id: 'track-b',
                    name: 'B',
                    kind: 'midi',
                    muted: false,
                    soloed: false,
                    soloSafe: false,
                    armed: false,
                    gain: 0.8,
                    pan: 0,
                    automationMode: 'read',
                    clipCount: 0,
                    deviceCount: 0,
                    clips: [],
                    devices: [],
                },
            ],
            adjustmentLayers: [
                {
                    id: 'layer-all',
                    name: 'All',
                    effectType: 'eq',
                    parameters: [],
                    affectedTrackIds: [],
                    insertionIndex: 0,
                    regions: [],
                    enabled: true,
                    mix: 1,
                    color: '#ffffff',
                },
            ],
        };

        expect(
            getPlannedActionAffectedIdsWithOwners(
                { type: 'addAdjustmentRegion', payload: { layerId: 'layer-all', startBeat: 0, endBeat: 4 } },
                layerContext
            )
        ).toEqual(expect.arrayContaining(['layer-all', 'track-a', 'track-b']));
    });

    it('includes modulator target tracks and transitive linked automation lane followers when removing a track', () => {
        const indirectContext: ProjectContext = {
            ...context,
            tracks: [
                ...context.tracks,
                {
                    id: 'track-b',
                    name: 'B',
                    kind: 'midi',
                    muted: false,
                    soloed: false,
                    soloSafe: false,
                    armed: false,
                    gain: 0.8,
                    pan: 0,
                    automationMode: 'read',
                    clipCount: 0,
                    deviceCount: 0,
                    clips: [],
                    devices: [],
                },
                {
                    id: 'track-c',
                    name: 'C',
                    kind: 'audio',
                    muted: false,
                    soloed: false,
                    soloSafe: false,
                    armed: false,
                    gain: 0.8,
                    pan: 0,
                    automationMode: 'read',
                    clipCount: 0,
                    deviceCount: 0,
                    clips: [],
                    devices: [],
                },
            ],
            modulators: [
                {
                    id: 'mod-1',
                    trackId: 'track-a',
                    mappings: [{ targetTrackId: 'track-b', targetDeviceId: 'dev-b', targetParamId: 'gain' }],
                },
            ],
            automationLanes: [
                {
                    id: 'lane-a',
                    trackId: 'track-a',
                    parameterId: 'gain',
                    name: 'Gain',
                    enabled: true,
                    minValue: 0,
                    maxValue: 1,
                    points: [],
                },
                {
                    id: 'lane-c',
                    trackId: 'track-c',
                    parameterId: 'gain',
                    name: 'Gain',
                    enabled: true,
                    linkedLaneId: 'lane-a',
                    minValue: 0,
                    maxValue: 1,
                    points: [],
                },
            ],
        };

        expect(
            getPlannedActionAffectedIdsWithOwners(
                { type: 'removeTrack', payload: { trackId: 'track-a' } },
                indirectContext
            )
        ).toEqual(expect.arrayContaining(['track-a', 'track-b', 'track-c']));
    });

    it('includes followChordTrack tracks and their MIDI clips for chord track edits', () => {
        const chordContext: ProjectContext = {
            ...context,
            tracks: [
                ...context.tracks,
                {
                    id: 'track-chord-follower',
                    name: 'Follower',
                    kind: 'midi',
                    muted: false,
                    soloed: false,
                    soloSafe: false,
                    armed: false,
                    followChordTrack: true,
                    gain: 0.8,
                    pan: 0,
                    automationMode: 'read',
                    clipCount: 2,
                    alternativeClipIds: ['clip-alt-1'],
                    deviceCount: 0,
                    clips: [
                        { id: 'clip-midi-1', name: 'MIDI 1', type: 'midi', startBeat: 0, endBeat: 4, noteCount: 1 },
                        { id: 'clip-audio-1', name: 'Audio 1', type: 'audio', startBeat: 0, endBeat: 4, noteCount: 0 },
                    ],
                    devices: [],
                },
            ],
        };

        const chordActions = [
            { type: 'addChordEvent', payload: { beat: 0, root: 0, quality: 'major', duration: 4 } },
            { type: 'toggleChordTrack', payload: undefined },
            { type: 'clearChordTrack', payload: undefined },
        ] as const;

        for (const action of chordActions) {
            const affected = getPlannedActionAffectedIdsWithOwners(action, chordContext);
            expect(affected).toEqual(expect.arrayContaining(['track-chord-follower', 'clip-midi-1', 'clip-alt-1']));
            expect(affected).not.toContain('clip-audio-1');
            expect(affected).not.toContain('track-a');
        }
    });
});
