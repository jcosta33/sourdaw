import { describe, expect, it } from 'vitest';

import { FADER_MAX_GAIN } from '#/utils/audioLevelLaw';

import { type ProjectContext } from '../../../models/ProjectContext';
import { type RuntimeAction } from '../../../models/RuntimeAction';
import {
    bridgeMasterVcaToolCall,
    masterVcaActionNames,
    masterVcaStrategyRegistry,
    type MasterVcaCallName,
} from '../masterVcaStrategy';

function createTrack({
    id,
    kind,
    vcaGroupId = null,
}: {
    id: string;
    kind: string;
    vcaGroupId?: string | null;
}): ProjectContext['tracks'][number] {
    return {
        id,
        name: id,
        kind,
        muted: false,
        soloed: false,
        soloSafe: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        automationMode: 'read',
        vcaGroupId,
        clipCount: 0,
        deviceCount: 0,
        clips: [],
        devices: [],
        sends: [],
    };
}

const projectContext: ProjectContext = {
    tempo: 120,
    timeSignature: [4, 4],
    isPlaying: false,
    isRecording: false,
    isLooping: false,
    loopStart: 0,
    loopEnd: 8,
    punchInEnabled: false,
    punchInBeat: 0,
    punchOutBeat: 8,
    metronomeEnabled: false,
    metronomeVolume: 0.5,
    masterGain: 0.8,
    tracks: [
        createTrack({ id: 'vca-drums', kind: 'vca' }),
        createTrack({ id: 'track-vocals', kind: 'audio', vcaGroupId: 'vca-drums' }),
        createTrack({ id: 'bus-reverb', kind: 'bus' }),
        createTrack({ id: 'folder-band', kind: 'folder' }),
        createTrack({ id: 'master', kind: 'master' }),
    ],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'mix',
    playheadPosition: 0,
};

function bridge(call: { arguments: Record<string, unknown>; name: string }, context: ProjectContext = projectContext) {
    return bridgeMasterVcaToolCall({ call, context, index: 7 });
}

type ExactKeyGuardCase<Name extends MasterVcaCallName> = {
    [StrategyName in Name]: {
        action: Extract<RuntimeAction, { type: StrategyName }>;
        arguments: Record<string, unknown>;
        name: StrategyName;
        reason: string;
    };
}[Name];

const exactKeyGuardCases = [
    {
        action: { type: 'setMasterGain', payload: { gain: 0.7 } },
        arguments: { gain: 0.7 },
        name: 'setMasterGain',
        reason: `Expected only a changed finite master gain from 0 through ${FADER_MAX_GAIN}`,
    },
    {
        action: { type: 'setTrackVca', payload: { trackId: 'bus-reverb', vcaTrackId: 'vca-drums' } },
        arguments: { trackId: 'bus-reverb', vcaTrackId: 'vca-drums' },
        name: 'setTrackVca',
        reason: 'Expected an eligible existing track and a changed VCA track ID or null',
    },
] as const satisfies readonly ExactKeyGuardCase<MasterVcaCallName>[];

type ExactKeyGuardCaseName = (typeof exactKeyGuardCases)[number]['name'];
type AllExactKeyGuardsCovered = Exclude<MasterVcaCallName, ExactKeyGuardCaseName> extends never ? true : never;

function assertAllExactKeyGuardsCovered(
    cases: AllExactKeyGuardsCovered extends true ? typeof exactKeyGuardCases : never
): typeof exactKeyGuardCases {
    return cases;
}

describe('masterVcaStrategy', () => {
    it('registers the complete family exactly once and leaves unrelated calls for the legacy bridge', () => {
        expect([...masterVcaStrategyRegistry.keys()]).toEqual(masterVcaActionNames);
        expect(bridge({ name: 'setTempo', arguments: { bpm: 128 } })).toBeNull();
    });

    it('rejects extra fields for every master and VCA strategy', () => {
        for (const testCase of assertAllExactKeyGuardsCovered(exactKeyGuardCases)) {
            expect(bridge({ name: testCase.name, arguments: testCase.arguments })).toEqual(testCase.action);
            expect(bridge({ name: testCase.name, arguments: { ...testCase.arguments, unexpected: true } })).toEqual({
                index: 7,
                name: testCase.name,
                reason: testCase.reason,
            });
        }
    });

    it('grounds only changed finite master gains at their exact bounds', () => {
        expect(bridge({ name: 'setMasterGain', arguments: { gain: 0 } })).toEqual({
            type: 'setMasterGain',
            payload: { gain: 0 },
        });
        expect(bridge({ name: 'setMasterGain', arguments: { gain: FADER_MAX_GAIN } })).toEqual({
            type: 'setMasterGain',
            payload: { gain: FADER_MAX_GAIN },
        });

        const masterRejections = [
            { gain: Number.NaN },
            { gain: '0.7' },
            { gain: true },
            { gain: -0.01 },
            { gain: 0.8 },
            { gainDb: 3, gain: 0.7 },
            { gainDb: 3, extra: true },
        ];
        for (const argumentsPayload of masterRejections) {
            expect(bridge({ name: 'setMasterGain', arguments: argumentsPayload })).toEqual({
                index: 7,
                name: 'setMasterGain',
                reason: `Expected only a changed finite master gain from 0 through ${FADER_MAX_GAIN}`,
            });
        }
    });

    it('names the level law reason when a master level is above the control ceiling', () => {
        const refusals = [
            {
                name: 'setMasterGain',
                arguments: { gainDb: 9.5 },
                reason: "9.5 dB is above this control's ceiling of 6.0 dB",
            },
            {
                name: 'setMasterGain',
                arguments: { gain: FADER_MAX_GAIN + 0.01 },
                reason: "6.04 dB is above this control's ceiling of 6.0 dB",
            },
        ];
        for (const { name, arguments: argumentsPayload, reason } of refusals) {
            expect(bridge({ name, arguments: argumentsPayload })).toEqual({ index: 7, name, reason });
        }
    });

    it('admits an in-range decibel level on master', () => {
        expect(bridge({ name: 'setMasterGain', arguments: { gainDb: 3 } })).toMatchObject({ type: 'setMasterGain' });
    });

    it('grounds canonical setTrackVca assignments and unassignments while rejecting unchanged or invalid targets', () => {
        expect(bridge({ name: 'setTrackVca', arguments: { trackId: 'bus-reverb', vcaTrackId: 'vca-drums' } })).toEqual({
            type: 'setTrackVca',
            payload: { trackId: 'bus-reverb', vcaTrackId: 'vca-drums' },
        });
        expect(bridge({ name: 'setTrackVca', arguments: { trackId: 'track-vocals', vcaTrackId: null } })).toEqual({
            type: 'setTrackVca',
            payload: { trackId: 'track-vocals', vcaTrackId: null },
        });

        expect(
            bridge({ name: 'setTrackVca', arguments: { trackId: 'track-vocals', vcaTrackId: 'vca-drums' } })
        ).toMatchObject({ index: 7, name: 'setTrackVca' });
        expect(bridge({ name: 'setTrackVca', arguments: { trackId: 'bus-reverb', vcaTrackId: null } })).toMatchObject({
            index: 7,
            name: 'setTrackVca',
        });
        expect(
            bridge({ name: 'setTrackVca', arguments: { trackId: 'master', vcaTrackId: 'vca-drums' } })
        ).toMatchObject({ index: 7, name: 'setTrackVca' });
        expect(
            bridge({ name: 'setTrackVca', arguments: { trackId: 'vca-drums', vcaTrackId: 'vca-drums' } })
        ).toMatchObject({ index: 7, name: 'setTrackVca' });
        expect(
            bridge({ name: 'setTrackVca', arguments: { trackId: 'bus-reverb', vcaTrackId: 'missing' } })
        ).toMatchObject({ index: 7, name: 'setTrackVca' });
    });
});
