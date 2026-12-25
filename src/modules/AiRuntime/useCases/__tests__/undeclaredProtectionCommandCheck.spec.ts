import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { defaultTimelineEditingState, timelineEditingStore } from '#/modules/Arrangement/stores';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { midiStore } from '#/modules/MIDI/stores';
import { type AppAction } from '#/utils/handlerContract';

import { type ProjectContext } from '../../models/ProjectContext';
import { getApplicationProtectedObjects } from '../agentReference/getApplicationProtectedObjects';
import { proposalProtection } from '../agentReference/proposalProtection';
import { compilePlannedActionCommandBatch } from '../compilePlannedActionCommandBatch';
import { groundCompiledCommandBatch } from '../groundCompiledCommandBatch';

registerDeviceEnginePorts();

/**
 * A provider may leave a protected track out of its declared scope. These cases hold the commands
 * themselves against the protection the application reads from the request, with no provider-declared
 * protection anywhere, so none of them can be satisfied by the declared-scope comparison.
 */
const REQUEST = 'make it warmer, do not touch the bass';
const BASS = { id: 'track-bass', name: 'Bass' };

type Track = ProjectContext['tracks'][number];

function track(input: Pick<Track, 'id' | 'name' | 'kind'> & Partial<Track>): Track {
    return {
        muted: false,
        soloed: false,
        soloSafe: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        automationMode: 'read',
        outputId: 'master',
        clips: [],
        devices: [],
        sends: [],
        ...input,
        clipCount: input.clips?.length ?? 0,
        deviceCount: input.devices?.length ?? 0,
    };
}

function clip(id: string, type: 'audio' | 'midi', startBeat = 0): Track['clips'][number] {
    return { id, name: id, type, startBeat, endBeat: startBeat + 16, noteCount: 0 };
}

function lane(id: string, trackId: string): NonNullable<ProjectContext['automationLanes']>[number] {
    return {
        id,
        trackId,
        parameterId: 'gain',
        name: 'Gain',
        enabled: true,
        minValue: 0,
        maxValue: 1,
        points: [
            { beat: 0, value: 0.5, curve: 'linear' },
            { beat: 8, value: 0.6, curve: 'linear' },
        ],
    };
}

function projectContext(): ProjectContext {
    return {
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
        automationLanes: [lane('lane-bass-gain', BASS.id), lane('lane-bus-gain', 'bus-bass')],
        adjustmentLayers: [
            {
                id: 'layer-low',
                name: 'Low Shelf',
                effectType: 'eq',
                parameters: [],
                affectedTrackIds: [BASS.id],
                insertionIndex: 0,
                regions: [],
                enabled: true,
                mix: 1,
                color: '#ffffff',
            },
        ],
        sections: [{ id: 'section-verse', name: 'Verse', startBeat: 0, endBeat: 16 }],
        sidechainRoutes: [
            {
                id: 'route-drums-bass',
                sourceTrackId: 'track-drums',
                targetTrackId: BASS.id,
                targetDeviceId: 'device-bass',
                targetParameterId: 'threshold',
                gain: 1,
            },
        ],
        availableDeviceTypes: [{ id: 'builtin-limiter', name: 'Limiter', parameters: [] }],
        tracks: [
            track({ id: 'track-drums', name: 'Drums', kind: 'audio', clips: [clip('clip-drums', 'audio')] }),
            track({ id: 'track-vocals', name: 'Vocals', kind: 'audio', clips: [clip('clip-vocals', 'audio')] }),
            track({
                ...BASS,
                kind: 'midi',
                outputId: 'bus-bass',
                vcaGroupId: 'vca-rhythm',
                clips: [clip('clip-bass', 'midi'), clip('clip-bass-late', 'midi', 16)],
                devices: [{ id: 'device-bass', type: 'builtin-limiter', bypassed: false, parameters: [] }],
            }),
            track({
                id: 'bus-bass',
                name: 'Low Bus',
                kind: 'bus',
                devices: [{ id: 'device-bus', type: 'builtin-limiter', bypassed: false, parameters: [] }],
            }),
            track({ id: 'vca-rhythm', name: 'Rhythm', kind: 'vca', gain: 0.75 }),
            track({ id: 'master', name: 'Master', kind: 'master', outputId: 'hw_out' }),
        ],
        selectedTrackId: null,
        selectedClipId: null,
        selectedClipIds: [],
        activeView: 'arrange',
        playheadPosition: 0,
    };
}

function applicationProtection(context: ProjectContext) {
    return getApplicationProtectedObjects({ actions: [], context, prompt: REQUEST });
}

function findBassChange(action: AppAction, context: ProjectContext) {
    return proposalProtection.findChange(
        [action],
        { protectedUnchanged: applicationProtection(context), protectedControls: [] },
        context
    );
}

function compileAgainstApplicationProtection(action: AppAction, context: ProjectContext) {
    return compilePlannedActionCommandBatch({
        actions: [action],
        actionLabels: [action.type],
        autoCommit: false,
        context,
        group: { groupId: 'group-1', groupLabel: 'Prompt action' },
        intent: REQUEST,
        mode: 'preview',
        projectRevision: 'revision-1',
        protectedTargetIds: applicationProtection(context).map((object) => object.id),
        runId: 'run-1',
    });
}

type Case = { label: string; action: AppAction };

const ARRAY_TARGET_CASES: Case[] = [
    {
        label: 'a section gain ride over every track',
        action: {
            type: 'automateTrackGainRange',
            payload: {
                trackIds: ['track-drums', 'track-vocals', BASS.id],
                sectionName: 'Verse',
                sectionId: 'section-verse',
                startBeat: 0,
                endBeat: 16,
                gainDb: -2,
            },
        },
    },
    {
        label: 'a section send ride over every track',
        action: {
            type: 'automateSendRange',
            payload: {
                trackIds: ['track-vocals', BASS.id],
                busId: 'bus-bass',
                sectionName: 'Verse',
                sectionId: 'section-verse',
                startBeat: 0,
                endBeat: 16,
                reductionDb: 3,
            },
        },
    },
    {
        label: 'send tails over several sections',
        action: {
            type: 'automateSendRanges',
            payload: {
                trackIds: ['track-vocals', BASS.id],
                busId: 'bus-bass',
                sectionIds: ['section-verse'],
                tailBars: 1,
                targetLevelDb: -12,
            },
        },
    },
    {
        label: 'a clip move set holding the Bass clip',
        action: {
            type: 'moveClips',
            payload: {
                moves: [
                    { clipId: 'clip-drums', trackId: 'track-drums', startBeat: 4 },
                    { clipId: 'clip-bass', trackId: BASS.id, startBeat: 4 },
                ],
                ripple: false,
            },
        },
    },
    {
        label: 'gluing the Bass clips',
        action: { type: 'glueClips', payload: { clipIds: ['clip-bass', 'clip-bass-late'] } },
    },
    {
        label: 'crossfading the Bass clips',
        action: { type: 'crossfadeClips', payload: { clipAId: 'clip-bass', clipBId: 'clip-bass-late' } },
    },
];

const NAMING_CASES: Case[] = [
    {
        label: 'a parameter ride over a beat range on Bass',
        action: {
            type: 'automateParameterRange',
            payload: { trackId: BASS.id, parameterId: 'gain', range: { startBeat: 0, endBeat: 8 }, value: 0.5 },
        },
    },
    {
        label: 'a send from Bass',
        action: { type: 'addSend', payload: { trackId: BASS.id, busId: 'bus-bass', level: 0.3 } },
    },
    {
        label: 'putting Bass in a VCA track',
        action: { type: 'setTrackVca', payload: { trackId: BASS.id, vcaTrackId: 'vca-rhythm' } },
    },
    {
        label: 'taking Bass out of its VCA track',
        action: { type: 'setTrackVca', payload: { trackId: BASS.id, vcaTrackId: null } },
    },
    { label: 'duplicating the Bass track', action: { type: 'duplicateTrack', payload: { trackId: BASS.id } } },
    {
        label: 'the Bass fader',
        action: { type: 'setTrackGain', payload: { trackId: BASS.id, gain: 0.5, expectedGain: 0.8 } },
    },
    { label: 'the Bass pan', action: { type: 'setTrackPan', payload: { trackId: BASS.id, pan: 10, expectedPan: 0 } } },
    {
        label: 'the Bass mute',
        action: { type: 'muteTrack', payload: { trackId: BASS.id, muted: true, expectedMuted: false } },
    },
    { label: 'the Bass name', action: { type: 'renameTrack', payload: { trackId: BASS.id, name: 'Low' } } },
    { label: 'the Bass output', action: { type: 'setTrackOutput', payload: { trackId: BASS.id, outputId: 'master' } } },
    {
        label: 'a new device on Bass',
        action: { type: 'addDevice', payload: { trackId: BASS.id, deviceType: 'builtin-limiter' } },
    },
    { label: 'removing Bass', action: { type: 'removeTrack', payload: { trackId: BASS.id } } },
    { label: 'duplicating the Bass clip', action: { type: 'duplicateClip', payload: { clipId: 'clip-bass' } } },
    { label: 'removing the Bass clip', action: { type: 'removeClip', payload: { clipId: 'clip-bass' } } },
    {
        label: 'removing the Bass clip and closing the gap',
        action: { type: 'removeClip', payload: { clipId: 'clip-bass', ripple: true } },
    },
    {
        label: 'thinning the Bass automation lane',
        action: { type: 'thinAutomation', payload: { laneId: 'lane-bass-gain' } },
    },
    {
        label: 'reversing the Bass automation lane',
        action: { type: 'reverseAutomation', payload: { laneId: 'lane-bass-gain' } },
    },
];

/** Commands naming no Bass track id, which the compiler's protected-id comparison does not see. */
const OWNED_OBJECT_CASES: Case[] = [
    { label: 'a tempo change, which retimes every clip', action: { type: 'setTempo', payload: { bpm: 100 } } },
    {
        label: 'a parameter of a Bass device',
        action: { type: 'setDeviceParameter', payload: { deviceId: 'device-bass', paramId: 'ceiling', value: -1 } },
    },
    {
        label: 'bypassing a Bass device',
        action: { type: 'bypassDevice', payload: { deviceId: 'device-bass', bypassed: true } },
    },
    { label: 'removing a Bass device', action: { type: 'removeDevice', payload: { deviceId: 'device-bass' } } },
    { label: 'the Bass clip gain', action: { type: 'setClipGain', payload: { clipId: 'clip-bass', gain: 0.5 } } },
    {
        label: 'stripping silence from the Bass clip',
        action: { type: 'stripSilence', payload: { clipId: 'clip-bass' } },
    },
    {
        label: 'notes added to the Bass clip',
        action: {
            type: 'addNotes',
            payload: { clipId: 'clip-bass', notes: [{ pitch: 36, startBeat: 0, duration: 1, velocity: 100 }] },
        },
    },
    {
        label: 'transposing the Bass clip',
        action: { type: 'transposeNotes', payload: { clipId: 'clip-bass', semitones: 2 } },
    },
    {
        label: 'a point on the Bass automation lane',
        action: { type: 'addAutomationPoint', payload: { laneId: 'lane-bass-gain', beat: 4, value: 0.3 } },
    },
    {
        label: 'disabling the Bass automation lane',
        action: { type: 'setAutomationLaneEnabled', payload: { laneId: 'lane-bass-gain', enabled: false } },
    },
    {
        label: 'the gain of a VCA track Bass belongs to',
        action: { type: 'setTrackGain', payload: { trackId: 'vca-rhythm', gain: 0.5, expectedGain: 0.75 } },
    },
    {
        label: 'a region on an adjustment layer processing Bass',
        action: { type: 'addAdjustmentRegion', payload: { layerId: 'layer-low', startBeat: 0, endBeat: 8 } },
    },
];

/** Processing downstream of Bass leaves Bass's own data alone and stays allowed. */
const DOWNSTREAM_CONTROLS: Case[] = [
    {
        label: 'the fader of the bus Bass is routed to',
        action: { type: 'setTrackGain', payload: { trackId: 'bus-bass', gain: 0.5, expectedGain: 0.8 } },
    },
    {
        label: 'a parameter on the bus Bass is routed to',
        action: { type: 'setDeviceParameter', payload: { deviceId: 'device-bus', paramId: 'ceiling', value: -1 } },
    },
    {
        label: 'a new device on Master',
        action: { type: 'addDevice', payload: { trackId: 'master', deviceType: 'builtin-limiter' } },
    },
    { label: 'the Master level', action: { type: 'setMasterGain', payload: { gain: 0.7 } } },
];

beforeEach(() => {
    fillCommandRegisteredPorts();
    for (const handlers of getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true })) {
        registerHandlerMap(handlers);
    }
});

afterEach(() => {
    clearHandlerRegistry();
    midiStore.set(null);
    timelineEditingStore.set(defaultTimelineEditingState);
});

describe('the protection the application reads with no provider declaration', () => {
    it('reads Bass, and Bass alone, from the request', () => {
        expect(applicationProtection(projectContext())).toEqual([BASS]);
    });
});

describe('a command reaching Bass', () => {
    it.each([...ARRAY_TARGET_CASES, ...NAMING_CASES, ...OWNED_OBJECT_CASES])(
        'is found by the application protection check: $label',
        ({ action }) => {
            expect(findBassChange(action, projectContext())).toEqual(BASS);
        }
    );

    // The protection check does not see this one: no Bass object is named or owned by the command.
    it('is refused by the command compiler alone: removing the source of a sidechain feeding a Bass device', () => {
        const action: AppAction = { type: 'removeTrack', payload: { trackId: 'track-drums' } };

        expect(() => compileAgainstApplicationProtection(action, projectContext())).toThrow(
            'Track removal targets protected objects: track-bass'
        );
    });
});

describe('indirect edits that change a protected track', () => {
    it('refuses adding a region to an all-tracks adjustment layer, and allows one targeting only Vocals', () => {
        const base = projectContext();
        const existingLayers = base.adjustmentLayers ?? [];
        const context: ProjectContext = {
            ...base,
            adjustmentLayers: [
                ...existingLayers,
                {
                    id: 'layer-all',
                    name: 'All Tracks Shelf',
                    effectType: 'eq',
                    parameters: [],
                    affectedTrackIds: [],
                    insertionIndex: 1,
                    regions: [],
                    enabled: true,
                    mix: 1,
                    color: '#ffffff',
                },
                {
                    id: 'layer-vocals',
                    name: 'Vocals Shelf',
                    effectType: 'eq',
                    parameters: [],
                    affectedTrackIds: ['track-vocals'],
                    insertionIndex: 2,
                    regions: [],
                    enabled: true,
                    mix: 1,
                    color: '#ffffff',
                },
            ],
        };

        expect(
            findBassChange(
                { type: 'addAdjustmentRegion', payload: { layerId: 'layer-all', startBeat: 0, endBeat: 8 } },
                context
            )
        ).toEqual(BASS);
        expect(
            findBassChange(
                { type: 'addAdjustmentRegion', payload: { layerId: 'layer-vocals', startBeat: 0, endBeat: 8 } },
                context
            )
        ).toBeNull();
    });

    it('refuses removing a track hosting a modulator mapped to Bass, allows unmapped removal and non-removal edits', () => {
        const base = projectContext();
        const context: ProjectContext = {
            ...base,
            tracks: [
                ...base.tracks,
                track({ id: 'track-synth', name: 'Synth', kind: 'midi' }),
                track({ id: 'track-pad', name: 'Pad', kind: 'midi' }),
            ],
            modulators: [
                {
                    id: 'mod-lfo-1',
                    trackId: 'track-synth',
                    mappings: [{ targetTrackId: BASS.id, targetDeviceId: 'device-bass', targetParamId: 'threshold' }],
                },
            ],
        };

        expect(findBassChange({ type: 'removeTrack', payload: { trackId: 'track-synth' } }, context)).toEqual(BASS);
        expect(findBassChange({ type: 'removeTrack', payload: { trackId: 'track-pad' } }, context)).toBeNull();
        expect(
            findBassChange(
                { type: 'setTrackGain', payload: { trackId: 'track-synth', gain: 0.5, expectedGain: 0.8 } },
                context
            )
        ).toBeNull();
    });

    it('refuses removing a track whose automation lane feeds a Bass lane directly or transitively, and handles cycles', () => {
        const base = projectContext();
        const context: ProjectContext = {
            ...base,
            tracks: [
                ...base.tracks,
                track({ id: 'track-synth', name: 'Synth', kind: 'midi' }),
                track({ id: 'track-keys', name: 'Keys', kind: 'midi' }),
                track({ id: 'track-pad', name: 'Pad', kind: 'midi' }),
            ],
            automationLanes: [
                { ...lane('lane-synth-gain', 'track-synth'), linkedLaneId: 'lane-cycle-b' },
                { ...lane('lane-keys-gain', 'track-keys'), linkedLaneId: 'lane-synth-gain' },
                { ...lane('lane-bass-follower', BASS.id), linkedLaneId: 'lane-keys-gain' },
                { ...lane('lane-cycle-b', 'track-synth'), linkedLaneId: 'lane-synth-gain' },
                lane('lane-pad-gain', 'track-pad'),
            ],
        };

        expect(findBassChange({ type: 'removeTrack', payload: { trackId: 'track-synth' } }, context)).toEqual(BASS);
        expect(findBassChange({ type: 'removeTrack', payload: { trackId: 'track-keys' } }, context)).toEqual(BASS);
        expect(findBassChange({ type: 'removeTrack', payload: { trackId: 'track-pad' } }, context)).toBeNull();
        expect(
            findBassChange(
                { type: 'setTrackGain', payload: { trackId: 'track-synth', gain: 0.5, expectedGain: 0.8 } },
                context
            )
        ).toBeNull();

        const directContext: ProjectContext = {
            ...context,
            automationLanes: [
                lane('lane-synth-direct', 'track-synth'),
                { ...lane('lane-bass-direct', BASS.id), linkedLaneId: 'lane-synth-direct' },
            ],
        };
        expect(findBassChange({ type: 'removeTrack', payload: { trackId: 'track-synth' } }, directContext)).toEqual(
            BASS
        );
    });

    it('refuses chord track edits when Bass follows the chord track, or when a Bass MIDI clip is protected', () => {
        const base = projectContext();
        const followingContext: ProjectContext = {
            ...base,
            tracks: base.tracks.map((candidate) =>
                candidate.id === BASS.id ? { ...candidate, followChordTrack: true } : candidate
            ),
        };
        const nonFollowingContext: ProjectContext = {
            ...base,
            tracks: base.tracks.map((candidate) =>
                candidate.id === BASS.id ? { ...candidate, followChordTrack: false } : candidate
            ),
        };
        const chordActions: AppAction[] = [
            { type: 'addChordEvent', payload: { beat: 0, root: 0, quality: 'major', duration: 4 } },
            { type: 'toggleChordTrack', payload: undefined },
            { type: 'clearChordTrack', payload: undefined },
        ];

        for (const action of chordActions) {
            expect(findBassChange(action, followingContext)).toEqual(BASS);
            expect(findBassChange(action, nonFollowingContext)).toBeNull();
            expect(findBassChange(action, base)).toBeNull();
        }
        expect(
            proposalProtection.findChange(
                [chordActions[0]!],
                { protectedUnchanged: [{ id: 'clip-bass', name: 'clip-bass' }], protectedControls: [] },
                followingContext
            )
        ).toEqual({ id: 'clip-bass', name: 'clip-bass' });
    });

    it('rejects grounding addChordEvent when Bass follows the chord track, and allows it when not following', () => {
        const base = projectContext();
        const followingContext: ProjectContext = {
            ...base,
            tracks: base.tracks.map((candidate) =>
                candidate.id === BASS.id ? { ...candidate, followChordTrack: true } : candidate
            ),
        };
        const nonFollowingContext: ProjectContext = {
            ...base,
            tracks: base.tracks.map((candidate) =>
                candidate.id === BASS.id ? { ...candidate, followChordTrack: false } : candidate
            ),
        };
        const prompt = 'add a chord at beat 0, C major';
        const groundAddChord = (context: ProjectContext) =>
            groundCompiledCommandBatch({
                toolCalls: [{ name: 'addChordEvent', arguments: { beat: 0, root: 0, quality: 'major' } }],
                context,
                prompt,
                projectRevision: undefined,
                compilerEvidence: undefined,
                workflowCapabilityId: undefined,
                selectedCompilations: [],
                transformCommands: [],
                transformTargetIds: [],
                creativeAuthority: undefined,
                requestProtections: {
                    request: prompt,
                    facts: { protectedUnchanged: [BASS], protectedControls: [] },
                    resolvedTrackClauses: [],
                },
                providerProposal: {
                    semantic: { classification: 'simple', uncertainty: [] },
                    objective: prompt,
                    constraints: [],
                    scope: { targetIds: [], targetRanges: [], protectedTargetIds: [], protectedRanges: [] },
                    capabilityIds: [],
                    assetIds: [],
                    alternatives: [],
                    validationStrategy: [],
                    stoppingConditions: [],
                },
            });

        expect(groundAddChord(followingContext)).toMatchObject({
            status: 'rejected',
            rejectionReason:
                'Provider action rejected: <batch>: Request changes "Bass", which a protection in it leaves alone',
        });
        expect(groundAddChord(nonFollowingContext)).toMatchObject({
            status: 'grounded',
        });
    });
});

describe('processing downstream of Bass', () => {
    it.each(DOWNSTREAM_CONTROLS)('passes both checks: $label', ({ action }) => {
        const context = projectContext();

        expect(findBassChange(action, context)).toBeNull();
        expect(() => compileAgainstApplicationProtection(action, context)).not.toThrow();
    });
});

describe('grounding a batch whose proposal declares no protection', () => {
    it('declares the protection the request states', () => {
        const action = {
            type: 'automateParameterRange',
            payload: { trackId: 'track-vocals', parameterId: 'pan', range: { startBeat: 0, endBeat: 4 }, value: 0.2 },
        };
        const prompt = 'automate Vocals pan to 0.2 from beat 0 to beat 4, do not touch the bass';

        const grounded = groundCompiledCommandBatch({
            toolCalls: [{ name: action.type, arguments: action.payload }],
            context: projectContext(),
            prompt,
            projectRevision: undefined,
            compilerEvidence: undefined,
            workflowCapabilityId: undefined,
            selectedCompilations: [],
            transformCommands: [],
            transformTargetIds: [],
            creativeAuthority: undefined,
            providerProposal: {
                semantic: { classification: 'simple', uncertainty: [] },
                objective: prompt,
                constraints: [],
                scope: { targetIds: ['track-vocals'], targetRanges: [], protectedTargetIds: [], protectedRanges: [] },
                capabilityIds: [],
                assetIds: [],
                alternatives: [],
                validationStrategy: [],
                stoppingConditions: [],
            },
        });

        expect(grounded).toMatchObject({
            status: 'grounded',
            providerProposal: { scope: { protectedTargetIds: [BASS.id] } },
        });
    });

    it('accepts no level change when the request lowers everything but leaves the protected track alone', () => {
        const prompt = 'turn everything down 2 dB but leave the Bass alone';
        const gain = 10 ** (-2 / 20);

        const grounded = groundCompiledCommandBatch({
            toolCalls: ['track-vocals', BASS.id].map((trackId) => ({
                name: 'setTrackGain',
                arguments: { trackId, gain },
            })),
            context: projectContext(),
            prompt,
            projectRevision: undefined,
            compilerEvidence: undefined,
            workflowCapabilityId: undefined,
            selectedCompilations: [],
            transformCommands: [],
            transformTargetIds: [],
            creativeAuthority: undefined,
            providerProposal: {
                semantic: { classification: 'simple', uncertainty: [] },
                objective: prompt,
                constraints: [],
                scope: {
                    targetIds: ['track-vocals', BASS.id],
                    targetRanges: [],
                    protectedTargetIds: [],
                    protectedRanges: [],
                },
                capabilityIds: [],
                assetIds: [],
                alternatives: [],
                validationStrategy: [],
                stoppingConditions: [],
            },
        });

        // Grounding refuses both level calls, before the protection check is reached.
        const refusals = Array<string>(2).fill('setTrackGain: Provider action is not grounded in the user request');
        expect(grounded).toMatchObject({
            status: 'rejected',
            rejectionReason: `Provider action rejected: ${refusals.join('; ')}`,
        });
        expect(grounded).not.toHaveProperty('actions');
    });

    it('refuses a command on a device of the protected track', () => {
        const prompt = 'bypass the Limiter on Bass, do not touch the bass';

        const grounded = groundCompiledCommandBatch({
            toolCalls: [{ name: 'bypassDevice', arguments: { deviceId: 'device-bass', bypassed: true } }],
            context: projectContext(),
            prompt,
            projectRevision: undefined,
            compilerEvidence: undefined,
            workflowCapabilityId: undefined,
            selectedCompilations: [],
            transformCommands: [],
            transformTargetIds: [],
            creativeAuthority: undefined,
            providerProposal: {
                semantic: { classification: 'simple', uncertainty: [] },
                objective: prompt,
                constraints: [],
                scope: { targetIds: ['device-bass'], targetRanges: [], protectedTargetIds: [], protectedRanges: [] },
                capabilityIds: [],
                assetIds: [],
                alternatives: [],
                validationStrategy: [],
                stoppingConditions: [],
            },
        });

        expect(grounded).toMatchObject({
            status: 'rejected',
            rejectionReason:
                'Provider action rejected: <batch>: Request changes "Bass", which a protection in it leaves alone',
        });
    });
});
