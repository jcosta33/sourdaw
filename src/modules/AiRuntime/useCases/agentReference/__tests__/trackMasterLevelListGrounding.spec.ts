import { describe, expect, it } from 'vitest';

import { type ProjectContext } from '../../../models/ProjectContext';
import { compileArbitraryCommandList } from '../../compileArbitraryCommandList';
import { bridgeGroundedLlmToolCalls } from '../bridgeGroundedLlmToolCalls';

type ProjectTrack = ProjectContext['tracks'][number];
type ProviderCall = Parameters<typeof bridgeGroundedLlmToolCalls>[0]['calls'][number];
type CompiledItem = Parameters<typeof compileArbitraryCommandList>[0]['calls'][number]['arguments'] extends infer T
    ? T extends { list?: { items?: (infer I)[] } }
        ? I
        : never
    : never;

const REVISION = 'rev-track-master-level-list';
const UNGROUNDED = 'Provider action is not grounded in the user request';
const GAIN_MISMATCH = 'Provider value gain does not match the user request';
const GAIN_DB_MISMATCH = 'Provider value gainDb does not match the user request';
const AMBIGUOUS_TRACK = 'Target trackId is ambiguous in the user request';

function createTrack({
    id,
    name,
    kind = 'audio',
    devices = [],
    clips = [],
}: {
    id: string;
    name: string;
    kind?: ProjectTrack['kind'];
    devices?: ProjectTrack['devices'];
    clips?: ProjectTrack['clips'];
}): ProjectTrack {
    return {
        id,
        name,
        kind,
        muted: false,
        soloed: false,
        soloSafe: false,
        armed: false,
        gain: 1,
        pan: 0,
        automationMode: 'read',
        outputId: kind === 'master' ? 'hw_out' : 'master',
        clipCount: clips.length,
        deviceCount: devices.length,
        clips,
        devices,
        sends: [],
    };
}

const vocals = createTrack({ id: 'track-vocals', name: 'Vocals' });
const kick = createTrack({ id: 'track-kick', name: 'Kick' });
const drums = createTrack({ id: 'track-drums', name: 'Drums' });
const keys = createTrack({ id: 'track-keys', name: 'Keys' });
const master = createTrack({ id: 'track-master', name: 'Master', kind: 'master' });

const projectContext: ProjectContext = {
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
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'mix',
    playheadPosition: 0,
    sections: [
        { id: 'section-verse', name: 'Verse', startBeat: 0, endBeat: 16 },
        { id: 'section-chorus', name: 'Chorus', startBeat: 16, endBeat: 32 },
    ],
    tracks: [vocals, kick, drums, keys, master],
};

const projectWithoutMasterTrack: ProjectContext = {
    ...projectContext,
    tracks: [vocals, kick, drums, keys],
};

const projectWithMasterVox: ProjectContext = {
    ...projectContext,
    tracks: [vocals, createTrack({ id: 'track-master-vox', name: 'Master Vox' }), master],
};

const projectWithMasterParameter: ProjectContext = {
    ...projectContext,
    tracks: [
        createTrack({
            id: 'track-vocals',
            name: 'Vocals',
            devices: [
                {
                    id: 'device-vocals-synth',
                    type: 'synth',
                    bypassed: false,
                    parameters: [
                        { id: 'master', name: 'Master', type: 'float', value: 0.8, minValue: 0, maxValue: 2, unit: '' },
                    ],
                },
            ],
        }),
        kick,
        master,
    ],
};

const projectWithReverbParameter: ProjectContext = {
    ...projectContext,
    tracks: [
        createTrack({
            id: 'track-vocals',
            name: 'Vocals',
            devices: [
                {
                    id: 'device-vocals-reverb',
                    type: 'builtin-reverb',
                    bypassed: false,
                    parameters: [
                        { id: 'mix', name: 'Reverb', type: 'float', value: 0.2, minValue: 0, maxValue: 1, unit: '%' },
                    ],
                },
            ],
        }),
        master,
    ],
};

const projectWithDrumTakeClip: ProjectContext = {
    ...projectContext,
    tracks: [
        vocals,
        createTrack({
            id: 'track-drums',
            name: 'Drums',
            clips: [{ id: 'clip-drum-take', name: 'Drum Take', type: 'audio', startBeat: 0, endBeat: 4, noteCount: 0 }],
        }),
        master,
    ],
};

const projectWithVocalTakeClip: ProjectContext = {
    ...projectContext,
    tracks: [
        createTrack({
            id: 'track-vocals',
            name: 'Vocals',
            clips: [
                { id: 'clip-vocal-take', name: 'Vocal Take', type: 'audio', startBeat: 0, endBeat: 4, noteCount: 0 },
            ],
        }),
        master,
    ],
};

const projectWithMasterDeviceId: ProjectContext = {
    ...projectContext,
    tracks: [
        createTrack({
            id: 'track-vocals',
            name: 'Vocals',
            devices: [{ id: 'master', type: 'synth', bypassed: false, parameters: [] }],
        }),
        master,
    ],
};

const projectWithMasterDeviceType: ProjectContext = {
    ...projectContext,
    tracks: [
        createTrack({
            id: 'track-vocals',
            name: 'Vocals',
            devices: [{ id: 'device-vocals-master', type: 'master', bypassed: false, parameters: [] }],
        }),
        master,
    ],
};

const projectWithMasterClip: ProjectContext = {
    ...projectContext,
    tracks: [
        createTrack({
            id: 'track-vocals',
            name: 'Vocals',
            clips: [{ id: 'clip-master', name: 'Master', type: 'audio', startBeat: 0, endBeat: 4, noteCount: 0 }],
        }),
        master,
    ],
};

const projectWithAudioTrackNamedMaster: ProjectContext = {
    ...projectContext,
    tracks: [
        vocals,
        createTrack({ id: 'track-audio-master', name: 'Master', kind: 'audio' }),
        createTrack({ id: 'track-main-bus', name: 'Main Output', kind: 'master' }),
    ],
};

const projectWithVocalsSend: ProjectContext = {
    ...projectContext,
    tracks: [
        {
            ...vocals,
            sends: [{ busId: 'track-fx-bus', level: 0.5, preFader: false }],
        },
        drums,
        createTrack({ id: 'track-fx-bus', name: 'FX Bus', kind: 'bus' }),
        master,
    ],
};

function directBridge(prompt: string, calls: ProviderCall[], context: ProjectContext = projectContext) {
    return bridgeGroundedLlmToolCalls({
        calls,
        context,
        projectRevision: REVISION,
        prompt,
        sectionSignatures: (context.sections ?? []).map((section) => ({
            sectionId: section.id,
            name: section.name,
            startBeat: section.startBeat,
            endBeat: section.endBeat,
        })),
    });
}

function compiledBridge(
    prompt: string,
    items: CompiledItem[],
    targetIds: string[],
    context: ProjectContext = projectContext
) {
    const compiled = compileArbitraryCommandList({
        context,
        revision: REVISION,
        calls: [
            {
                name: 'command.batch.propose',
                arguments: {
                    plan: {
                        semantic: { classification: 'simple', uncertainty: [] },
                        objective: prompt,
                        constraints: [],
                        scope: { targetIds, targetRanges: [], protectedTargetIds: [], protectedRanges: [] },
                        capabilityIds: [],
                        assetIds: [],
                        alternatives: [],
                        validationStrategy: [],
                        stoppingConditions: [],
                    },
                    list: { schemaVersion: 1, items },
                },
            },
        ],
    });
    if (compiled.status !== 'accepted' || compiled.compilerEvidence === undefined) {
        throw new Error(`Expected the list to compile: ${JSON.stringify(compiled)}`);
    }
    const compilerEvidence = compiled.compilerEvidence;
    return bridgeGroundedLlmToolCalls({
        calls: compilerEvidence.commands,
        compilerEvidence,
        context,
        projectRevision: REVISION,
        prompt,
        sectionSignatures: (context.sections ?? []).map((section) => ({
            sectionId: section.id,
            name: section.name,
            startBeat: section.startBeat,
            endBeat: section.endBeat,
        })),
    });
}

function trackItem(id: string, track: ProjectTrack, arguments_: Record<string, unknown>): CompiledItem {
    return {
        id,
        name: 'setTrackGain',
        arguments: arguments_,
        selector: {
            targetArgument: 'trackId',
            entity: 'track',
            where: { name: track.name },
            quantity: { unit: 'targets', exactly: 1 },
        },
    };
}

function masterItem(id: string, arguments_: Record<string, unknown>): CompiledItem {
    return {
        id,
        name: 'setMasterGain',
        arguments: arguments_,
    };
}

function bothRoutes(prompt: string, cases: { direct: ProviderCall[]; compiled: CompiledItem[]; targetIds: string[] }) {
    return {
        direct: directBridge(prompt, cases.direct),
        compiled: compiledBridge(prompt, cases.compiled, cases.targetIds),
    };
}

describe('track and master level list grounding', () => {
    it.each([
        {
            prompt: 'set Vocals volume to 75% and the master to 60%',
            direct: [
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
                { name: 'setMasterGain', arguments: { gain: 0.6 } },
            ],
            compiled: [trackItem('vocals', vocals, { gain: 0.75 }), masterItem('master', { gain: 0.6 })],
            targetIds: [vocals.id, master.id],
            expectedActions: [
                { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.75 } },
                { type: 'setMasterGain', payload: { gain: 0.6 } },
            ],
        },
        {
            prompt: 'set Vocals volume to -6 dB and the master to -3 dB',
            direct: [
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gainDb: -6 } },
                { name: 'setMasterGain', arguments: { gainDb: -3 } },
            ],
            compiled: [trackItem('vocals', vocals, { gainDb: -6 }), masterItem('master', { gainDb: -3 })],
            targetIds: [vocals.id, master.id],
            expectedActions: [
                { type: 'setTrackGain', payload: { trackId: vocals.id, gainDb: -6 } },
                { type: 'setMasterGain', payload: { gainDb: -3 } },
            ],
        },
        {
            prompt: 'turn Vocals down 2 dB and the master down 3 dB',
            direct: [
                { name: 'setTrackGain', arguments: { trackId: vocals.id, deltaDb: -2 } },
                { name: 'setMasterGain', arguments: { deltaDb: -3 } },
            ],
            compiled: [trackItem('vocals', vocals, { deltaDb: -2 }), masterItem('master', { deltaDb: -3 })],
            targetIds: [vocals.id, master.id],
            expectedActions: [
                { type: 'setTrackGain', payload: { trackId: vocals.id, deltaDb: -2 } },
                { type: 'setMasterGain', payload: { deltaDb: -3 } },
            ],
        },
        {
            prompt: 'Turn the Kick down 3 dB and the Master up 2 dB.',
            direct: [
                { name: 'setTrackGain', arguments: { trackId: kick.id, deltaDb: -3 } },
                { name: 'setMasterGain', arguments: { deltaDb: 2 } },
            ],
            compiled: [trackItem('kick', kick, { deltaDb: -3 }), masterItem('master', { deltaDb: 2 })],
            targetIds: [kick.id, master.id],
            expectedActions: [
                { type: 'setTrackGain', payload: { trackId: kick.id, deltaDb: -3 } },
                { type: 'setMasterGain', payload: { deltaDb: 2 } },
            ],
        },
        {
            prompt: 'set the master volume to 75% and Vocals to 60%',
            direct: [
                { name: 'setMasterGain', arguments: { gain: 0.75 } },
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.6 } },
            ],
            compiled: [masterItem('master', { gain: 0.75 }), trackItem('vocals', vocals, { gain: 0.6 })],
            targetIds: [master.id, vocals.id],
            expectedActions: [
                { type: 'setMasterGain', payload: { gain: 0.75 } },
                { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.6 } },
            ],
        },
    ])('grounds both calls on direct and compiled routes for "$prompt"', (testCase) => {
        const results = bothRoutes(testCase.prompt, testCase);

        expect(results.direct.rejections).toEqual([]);
        expect(results.direct.actions).toEqual(testCase.expectedActions);
        expect(results.compiled.rejections).toEqual([]);
        expect(results.compiled.actions).toEqual(testCase.expectedActions);
    });

    it.each([
        {
            prompt: 'set Vocals volume to 75% and set the master volume to 60%',
            direct: [
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
                { name: 'setMasterGain', arguments: { gain: 0.6 } },
            ],
            compiled: [trackItem('vocals', vocals, { gain: 0.75 }), masterItem('master', { gain: 0.6 })],
            targetIds: [vocals.id, master.id],
            expectedActions: [
                { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.75 } },
                { type: 'setMasterGain', payload: { gain: 0.6 } },
            ],
        },
        {
            prompt: 'turn Vocals down 2 dB and turn the master down 3 dB',
            direct: [
                { name: 'setTrackGain', arguments: { trackId: vocals.id, deltaDb: -2 } },
                { name: 'setMasterGain', arguments: { deltaDb: -3 } },
            ],
            compiled: [trackItem('vocals', vocals, { deltaDb: -2 }), masterItem('master', { deltaDb: -3 })],
            targetIds: [vocals.id, master.id],
            expectedActions: [
                { type: 'setTrackGain', payload: { trackId: vocals.id, deltaDb: -2 } },
                { type: 'setMasterGain', payload: { deltaDb: -3 } },
            ],
        },
        {
            prompt: 'turn the master down 2 dB and Vocals down 3 dB',
            direct: [
                { name: 'setMasterGain', arguments: { deltaDb: -2 } },
                { name: 'setTrackGain', arguments: { trackId: vocals.id, deltaDb: -3 } },
            ],
            compiled: [masterItem('master', { deltaDb: -2 }), trackItem('vocals', vocals, { deltaDb: -3 })],
            targetIds: [master.id, vocals.id],
            expectedActions: [
                { type: 'setMasterGain', payload: { deltaDb: -2 } },
                { type: 'setTrackGain', payload: { trackId: vocals.id, deltaDb: -3 } },
            ],
        },
    ])('keeps grounding baseline "$prompt" on both routes', (testCase) => {
        const results = bothRoutes(testCase.prompt, testCase);

        expect(results.direct.rejections).toEqual([]);
        expect(results.direct.actions).toEqual(testCase.expectedActions);
        expect(results.compiled.rejections).toEqual([]);
        expect(results.compiled.actions).toEqual(testCase.expectedActions);
    });

    it('keeps grounding edge cases for 3-item lists and projects without a Master track', () => {
        const withoutMaster = directBridge(
            'set the master volume to 75% and Vocals to 60%',
            [
                { name: 'setMasterGain', arguments: { gain: 0.75 } },
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.6 } },
            ],
            projectWithoutMasterTrack
        );
        expect(withoutMaster.rejections).toEqual([]);
        expect(withoutMaster.actions).toEqual([
            { type: 'setMasterGain', payload: { gain: 0.75 } },
            { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.6 } },
        ]);

        const trackTrackMaster = directBridge('set Vocals volume to 75%, Drums to 65%, and the master to 60%', [
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
            { name: 'setTrackGain', arguments: { trackId: drums.id, gain: 0.65 } },
            { name: 'setMasterGain', arguments: { gain: 0.6 } },
        ]);
        expect(trackTrackMaster.rejections).toEqual([]);
        expect(trackTrackMaster.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.75 } },
            { type: 'setTrackGain', payload: { trackId: drums.id, gain: 0.65 } },
            { type: 'setMasterGain', payload: { gain: 0.6 } },
        ]);

        const trackMasterTrack = directBridge('set Vocals volume to 75%, the master to 65%, and Drums to 60%', [
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
            { name: 'setMasterGain', arguments: { gain: 0.65 } },
            { name: 'setTrackGain', arguments: { trackId: drums.id, gain: 0.6 } },
        ]);
        expect(trackMasterTrack.rejections).toEqual([]);
        expect(trackMasterTrack.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.75 } },
            { type: 'setMasterGain', payload: { gain: 0.65 } },
            { type: 'setTrackGain', payload: { trackId: drums.id, gain: 0.6 } },
        ]);

        const masterTrackTrack = directBridge('set the master volume to 75%, Vocals to 65%, and Drums to 60%', [
            { name: 'setMasterGain', arguments: { gain: 0.75 } },
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.65 } },
            { name: 'setTrackGain', arguments: { trackId: drums.id, gain: 0.6 } },
        ]);
        expect(masterTrackTrack.rejections).toEqual([]);
        expect(masterTrackTrack.actions).toEqual([
            { type: 'setMasterGain', payload: { gain: 0.75 } },
            { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.65 } },
            { type: 'setTrackGain', payload: { trackId: drums.id, gain: 0.6 } },
        ]);

        const swappedAcrossMaster = directBridge('set Vocals volume to 75%, the master to 65%, and Drums to 60%', [
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.6 } },
            { name: 'setMasterGain', arguments: { gain: 0.65 } },
            { name: 'setTrackGain', arguments: { trackId: drums.id, gain: 0.75 } },
        ]);
        expect(swappedAcrossMaster.actions).toEqual([{ type: 'setMasterGain', payload: { gain: 0.65 } }]);
        expect(swappedAcrossMaster.rejections).toEqual([
            { index: 0, name: 'setTrackGain', reason: GAIN_MISMATCH },
            { index: 2, name: 'setTrackGain', reason: GAIN_MISMATCH },
        ]);

        const masterTrackMaster = directBridge('set the master volume to 75%, Vocals to 65%, and the master to 60%', [
            { name: 'setMasterGain', arguments: { gain: 0.75 } },
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.65 } },
            { name: 'setMasterGain', arguments: { gain: 0.6 } },
        ]);
        expect(masterTrackMaster.actions).toEqual([
            { type: 'setMasterGain', payload: { gain: 0.75 } },
            { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.65 } },
        ]);
        expect(masterTrackMaster.rejections).toEqual([
            { index: 2, name: 'setMasterGain', reason: 'Provider batch writes the same target field more than once' },
        ]);

        const swappedMasterTrackTrack = directBridge('set the master volume to 75%, Vocals to 65%, and Drums to 60%', [
            { name: 'setMasterGain', arguments: { gain: 0.75 } },
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.6 } },
            { name: 'setTrackGain', arguments: { trackId: drums.id, gain: 0.65 } },
        ]);
        expect(swappedMasterTrackTrack.actions).toEqual([{ type: 'setMasterGain', payload: { gain: 0.75 } }]);
        expect(swappedMasterTrackTrack.rejections).toEqual([
            { index: 1, name: 'setTrackGain', reason: GAIN_MISMATCH },
            { index: 2, name: 'setTrackGain', reason: GAIN_MISMATCH },
        ]);

        const decimalPercents = directBridge('set Vocals volume to 75.5% and the master to .5%', [
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.755 } },
            { name: 'setMasterGain', arguments: { gain: 0.005 } },
        ]);
        expect(decimalPercents.rejections).toEqual([]);
        expect(decimalPercents.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.755 } },
            { type: 'setMasterGain', payload: { gain: 0.005 } },
        ]);

        const percentToDbTrackTrack = directBridge('set Vocals volume to 75% and Drums to -3 dB', [
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
            { name: 'setTrackGain', arguments: { trackId: drums.id, gainDb: -3 } },
        ]);
        expect(percentToDbTrackTrack.rejections).toEqual([]);
        expect(percentToDbTrackTrack.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.75 } },
            { type: 'setTrackGain', payload: { trackId: drums.id, gainDb: -3 } },
        ]);

        const percentToDbTrackMaster = directBridge('set Vocals volume to 75% and the master to -3 dB', [
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
            { name: 'setMasterGain', arguments: { gainDb: -3 } },
        ]);
        expect(percentToDbTrackMaster.rejections).toEqual([]);
        expect(percentToDbTrackMaster.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.75 } },
            { type: 'setMasterGain', payload: { gainDb: -3 } },
        ]);

        const trackMasterTrackCompiled = compiledBridge(
            'set Vocals volume to 75%, the master to 65%, and Drums to 60%',
            [
                trackItem('vocals', vocals, { gain: 0.75 }),
                masterItem('master', { gain: 0.65 }),
                trackItem('drums', drums, { gain: 0.6 }),
            ],
            [vocals.id, master.id, drums.id]
        );
        expect(trackMasterTrackCompiled.rejections).toEqual([]);
        expect(trackMasterTrackCompiled.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.75 } },
            { type: 'setMasterGain', payload: { gain: 0.65 } },
            { type: 'setTrackGain', payload: { trackId: drums.id, gain: 0.6 } },
        ]);
    });

    it('grounds strict courtesy before master continuation', () => {
        const result = directBridge('set Vocals volume to 75%, please, and the master to 60%', [
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
            { name: 'setMasterGain', arguments: { gain: 0.6 } },
        ]);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.75 } },
            { type: 'setMasterGain', payload: { gain: 0.6 } },
        ]);
    });

    it('grounds master continuation alongside bare "master" device/parameter/clip/audio-track names and refuses setTrackGain on master', () => {
        for (const context of [
            projectWithMasterParameter,
            projectWithMasterDeviceId,
            projectWithMasterDeviceType,
            projectWithMasterClip,
            projectWithAudioTrackNamedMaster,
        ]) {
            const result = directBridge(
                'set Vocals volume to 75% and the master to 60%',
                [
                    { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
                    { name: 'setMasterGain', arguments: { gain: 0.6 } },
                ],
                context
            );
            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([
                { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.75 } },
                { type: 'setMasterGain', payload: { gain: 0.6 } },
            ]);
        }

        const audioMasterTarget = projectWithAudioTrackNamedMaster.tracks[1]!;
        const trackOnAudioMaster = directBridge(
            'set Vocals volume to 75% and the master to 60%',
            [
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
                { name: 'setTrackGain', arguments: { trackId: audioMasterTarget.id, gain: 0.6 } },
            ],
            projectWithAudioTrackNamedMaster
        );
        expect(trackOnAudioMaster.actions).toEqual([]);
        expect(trackOnAudioMaster.rejections).toEqual([
            { index: 0, name: 'setTrackGain', reason: UNGROUNDED },
            { index: 1, name: 'setTrackGain', reason: UNGROUNDED },
        ]);

        const trackMaster = directBridge(
            'set Vocals volume to 75% and the master to 60%',
            [
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
                { name: 'setTrackGain', arguments: { trackId: master.id, gain: 0.6 } },
            ],
            projectWithMasterParameter
        );
        expect(trackMaster.actions).toEqual([]);
        expect(trackMaster.rejections).toEqual([
            { index: 0, name: 'setTrackGain', reason: UNGROUNDED },
            { index: 1, name: 'setTrackGain', reason: UNGROUNDED },
        ]);
    });

    it('refuses setMasterGain when the continuation names a track called Master Vox', () => {
        const result = directBridge(
            'set Vocals volume to 75% and Master Vox to 60%',
            [
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
                { name: 'setMasterGain', arguments: { gain: 0.6 } },
            ],
            projectWithMasterVox
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([
            { index: 0, name: 'setTrackGain', reason: UNGROUNDED },
            { index: 1, name: 'setMasterGain', reason: UNGROUNDED },
        ]);
    });

    it('refuses master continuation on non-fader actions (setMetronomeVolume, setClipGain) and after a send clause', () => {
        const metronomePercent = directBridge('set metronome volume to 75% and the master to 60%', [
            { name: 'setMetronomeVolume', arguments: { volume: 0.6 } },
            { name: 'setMasterGain', arguments: { gain: 0.6 } },
        ]);
        expect(metronomePercent.actions).toEqual([]);
        expect(metronomePercent.rejections).toEqual([
            { index: 0, name: 'setMetronomeVolume', reason: 'Provider value volume does not match the user request' },
            { index: 1, name: 'setMasterGain', reason: UNGROUNDED },
        ]);

        const metronomeDb = directBridge('set metronome volume to -6 dB and the master to -3 dB', [
            { name: 'setMetronomeVolume', arguments: { volume: 0.7079 } },
            { name: 'setMasterGain', arguments: { gainDb: -3 } },
        ]);
        expect(metronomeDb.actions).toEqual([]);
        expect(metronomeDb.rejections).toEqual([
            {
                index: 0,
                name: 'setMetronomeVolume',
                reason: 'Provider value volume must use the decibel form the request states',
            },
            { index: 1, name: 'setMasterGain', reason: UNGROUNDED },
        ]);

        const clipGainDb = directBridge(
            'set clip Vocal Take gain to -6 dB and the master to -3 dB',
            [{ name: 'setClipGain', arguments: { clipId: 'clip-vocal-take', gainDb: -3 } }],
            projectWithVocalTakeClip
        );
        expect(clipGainDb.actions).toEqual([]);
        expect(clipGainDb.rejections).toEqual([{ index: 0, name: 'setClipGain', reason: UNGROUNDED }]);

        const sendThenTrack = directBridge(
            'set Vocals send to -6 dB and Drums to -3 dB',
            [{ name: 'setTrackGain', arguments: { trackId: drums.id, gainDb: -3 } }],
            projectWithVocalsSend
        );
        expect(sendThenTrack.actions).toEqual([]);
        expect(sendThenTrack.rejections).toEqual([{ index: 0, name: 'setTrackGain', reason: UNGROUNDED }]);
    });

    it('refuses continuation from qualified master heads, coordinated multi-track lists, trailing range qualifiers, and unit switches through dB', () => {
        for (const context of [projectContext, projectWithoutMasterTrack]) {
            const qualifiedMasterChorus = directBridge(
                'set the master volume to 75% in the chorus and Vocals to 60%',
                [
                    { name: 'setMasterGain', arguments: { gain: 0.75 } },
                    { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.6 } },
                ],
                context
            );
            expect(qualifiedMasterChorus.actions).toEqual([{ type: 'setMasterGain', payload: { gain: 0.75 } }]);
            expect(qualifiedMasterChorus.rejections).toEqual([{ index: 1, name: 'setTrackGain', reason: UNGROUNDED }]);
        }

        const qualifiedMasterOnlyForNow = directBridge('set the master volume to 75% only for now and Vocals to 60%', [
            { name: 'setMasterGain', arguments: { gain: 0.75 } },
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.6 } },
        ]);
        expect(qualifiedMasterOnlyForNow.actions).toEqual([{ type: 'setMasterGain', payload: { gain: 0.75 } }]);
        expect(qualifiedMasterOnlyForNow.rejections).toEqual([{ index: 1, name: 'setTrackGain', reason: UNGROUNDED }]);

        const coordinatedTwo = directBridge('set Vocals and Drums volume to 75% and the master to 60%', [
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
            { name: 'setTrackGain', arguments: { trackId: drums.id, gain: 0.75 } },
            { name: 'setMasterGain', arguments: { gain: 0.6 } },
        ]);
        expect(coordinatedTwo.actions).toEqual([]);
        expect(coordinatedTwo.rejections).toEqual([
            { index: 0, name: 'setTrackGain', reason: UNGROUNDED },
            { index: 1, name: 'setTrackGain', reason: UNGROUNDED },
            { index: 2, name: 'setMasterGain', reason: UNGROUNDED },
        ]);

        const coordinatedThree = directBridge(
            'set Vocals and Drums volume to 75%, the master to 60%, and Keys to 50%',
            [
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
                { name: 'setTrackGain', arguments: { trackId: drums.id, gain: 0.75 } },
                { name: 'setMasterGain', arguments: { gain: 0.6 } },
                { name: 'setTrackGain', arguments: { trackId: keys.id, gain: 0.5 } },
            ]
        );
        expect(coordinatedThree.actions).toEqual([]);
        expect(coordinatedThree.rejections).toEqual([
            { index: 0, name: 'setTrackGain', reason: UNGROUNDED },
            { index: 1, name: 'setTrackGain', reason: UNGROUNDED },
            { index: 2, name: 'setMasterGain', reason: UNGROUNDED },
            { index: 3, name: 'setTrackGain', reason: UNGROUNDED },
        ]);

        const trailingRangeMember = directBridge(
            'set Vocals volume to 75%, the master to 60%, and Keys to 50% in the chorus',
            [
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
                { name: 'setMasterGain', arguments: { gain: 0.6 } },
                { name: 'setTrackGain', arguments: { trackId: keys.id, gain: 0.5 } },
            ]
        );
        expect(trailingRangeMember.actions).toEqual([]);
        expect(trailingRangeMember.rejections).toEqual([
            {
                index: 0,
                name: 'setTrackGain',
                reason: 'setTrackGain changes the level for the whole song; "Keys to 50% in the chorus" limits it to part of the song. Drop that range, or ask for volume automation over that section.',
            },
            {
                index: 1,
                name: 'setMasterGain',
                reason: 'setMasterGain changes the level for the whole song; "Keys to 50% in the chorus" limits it to part of the song. Drop that range, or ask for volume automation over that section.',
            },
            {
                index: 2,
                name: 'setTrackGain',
                reason: 'setTrackGain changes the level for the whole song; "Keys to 50% in the chorus" limits it to part of the song. Drop that range, or ask for volume automation over that section.',
            },
        ]);

        const trailingRangeClause = directBridge('set Vocals volume to 75%, the master to 60%, in the chorus', [
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
            { name: 'setMasterGain', arguments: { gain: 0.6 } },
        ]);
        expect(trailingRangeClause.actions).toEqual([]);
        expect(trailingRangeClause.rejections).toEqual([
            {
                index: 0,
                name: 'setTrackGain',
                reason: 'setTrackGain changes the level for the whole song; "in the chorus" limits it to part of the song. Drop that range, or ask for volume automation over that section.',
            },
            {
                index: 1,
                name: 'setMasterGain',
                reason: 'setMasterGain changes the level for the whole song; "in the chorus" limits it to part of the song. Drop that range, or ask for volume automation over that section.',
            },
        ]);

        const unitSwitchRefused = bothRoutes('set Vocals volume to 75%, Drums to -3 dB, and the master to 60%', {
            direct: [
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
                { name: 'setTrackGain', arguments: { trackId: drums.id, gainDb: -3 } },
                { name: 'setMasterGain', arguments: { gain: 0.6 } },
            ],
            compiled: [
                trackItem('vocals', vocals, { gain: 0.75 }),
                trackItem('drums', drums, { gainDb: -3 }),
                masterItem('master', { gain: 0.6 }),
            ],
            targetIds: [vocals.id, drums.id, master.id],
        });
        expect(unitSwitchRefused.direct.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.75 } },
            { type: 'setTrackGain', payload: { trackId: drums.id, gainDb: -3 } },
        ]);
        expect(unitSwitchRefused.direct.rejections).toEqual([{ index: 2, name: 'setMasterGain', reason: UNGROUNDED }]);
        expect(unitSwitchRefused.compiled.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.75 } },
            { type: 'setTrackGain', payload: { trackId: drums.id, gainDb: -3 } },
        ]);
        expect(unitSwitchRefused.compiled.rejections).toEqual([
            { index: 2, name: 'setMasterGain', reason: UNGROUNDED },
        ]);

        const unitSwitchToDbAllowed = directBridge(
            'set Vocals volume to 75%, Drums to -3 dB, and the master to -2 dB',
            [
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
                { name: 'setTrackGain', arguments: { trackId: drums.id, gainDb: -3 } },
                { name: 'setMasterGain', arguments: { gainDb: -2 } },
            ]
        );
        expect(unitSwitchToDbAllowed.rejections).toEqual([]);
        expect(unitSwitchToDbAllowed.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.75 } },
            { type: 'setTrackGain', payload: { trackId: drums.id, gainDb: -3 } },
            { type: 'setMasterGain', payload: { gainDb: -2 } },
        ]);
    });

    it('refuses master continuation across a device parameter, a clip, a qualified head, an intervening action, or mixed dB-to-percent', () => {
        const acrossReverb = directBridge(
            'set Vocals volume to 75%, Reverb to 30%, and the master to 60%',
            [
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
                { name: 'setMasterGain', arguments: { gain: 0.6 } },
            ],
            projectWithReverbParameter
        );
        expect(acrossReverb.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.75 } }]);
        expect(acrossReverb.rejections).toEqual([{ index: 1, name: 'setMasterGain', reason: UNGROUNDED }]);

        const acrossClip = directBridge(
            'set Vocals volume to -6 dB, Drum Take to -4 dB, and the master to -3 dB',
            [
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gainDb: -6 } },
                { name: 'setMasterGain', arguments: { gainDb: -3 } },
            ],
            projectWithDrumTakeClip
        );
        expect(acrossClip.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, gainDb: -6 } }]);
        expect(acrossClip.rejections).toEqual([{ index: 1, name: 'setMasterGain', reason: UNGROUNDED }]);

        const qualifiedDbHead = directBridge('set Vocals volume to -6 dB in the chorus and the master to -3 dB', [
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gainDb: -6 } },
            { name: 'setMasterGain', arguments: { gainDb: -3 } },
        ]);
        expect(qualifiedDbHead.actions).toEqual([]);
        expect(qualifiedDbHead.rejections).toEqual([
            {
                index: 0,
                name: 'setTrackGain',
                reason: 'setTrackGain changes the level for the whole song; "in the chorus" limits it to part of the song. Drop that range, or ask for volume automation over that section.',
            },
            { index: 1, name: 'setMasterGain', reason: UNGROUNDED },
        ]);

        const qualifiedPercentHead = directBridge('set Vocals volume to 75% in the chorus and the master to 60%', [
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
            { name: 'setMasterGain', arguments: { gain: 0.6 } },
        ]);
        expect(qualifiedPercentHead.actions).toEqual([]);
        expect(qualifiedPercentHead.rejections).toEqual([
            {
                index: 0,
                name: 'setTrackGain',
                reason: 'setTrackGain changes the level for the whole song; "in the chorus" limits it to part of the song. Drop that range, or ask for volume automation over that section.',
            },
            { index: 1, name: 'setMasterGain', reason: UNGROUNDED },
        ]);

        const interveningAction = directBridge('set Vocals volume to 75%, mute Keys, and the master to 60%', [
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
            { name: 'muteTrack', arguments: { trackId: keys.id, muted: true } },
            { name: 'setMasterGain', arguments: { gain: 0.6 } },
        ]);
        expect(interveningAction.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.75 } },
        ]);
        expect(interveningAction.rejections).toEqual([
            { index: 1, name: 'muteTrack', reason: AMBIGUOUS_TRACK },
            { index: 2, name: 'setMasterGain', reason: UNGROUNDED },
        ]);

        const mixedDbToPercent = directBridge('set Vocals volume to -6 dB and the master to 60%', [
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gainDb: -6 } },
            { name: 'setMasterGain', arguments: { gain: 0.6 } },
        ]);
        expect(mixedDbToPercent.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, gainDb: -6 } },
        ]);
        expect(mixedDbToPercent.rejections).toEqual([{ index: 1, name: 'setMasterGain', reason: UNGROUNDED }]);
    });

    it('rejects swapped values, wrong decibel form, and setTrackGain targeting master on direct and compiled routes', () => {
        const swappedTrackFirst = bothRoutes('set Vocals volume to 75% and the master to 60%', {
            direct: [
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.6 } },
                { name: 'setMasterGain', arguments: { gain: 0.75 } },
            ],
            compiled: [trackItem('vocals', vocals, { gain: 0.6 }), masterItem('master', { gain: 0.75 })],
            targetIds: [vocals.id, master.id],
        });
        expect(swappedTrackFirst.direct.actions).toEqual([]);
        expect(swappedTrackFirst.direct.rejections).toEqual([
            { index: 0, name: 'setTrackGain', reason: GAIN_MISMATCH },
            { index: 1, name: 'setMasterGain', reason: GAIN_MISMATCH },
        ]);
        expect(swappedTrackFirst.compiled.actions).toEqual([]);
        expect(swappedTrackFirst.compiled.rejections).toEqual([
            { index: 0, name: 'setTrackGain', reason: GAIN_MISMATCH },
            { index: 1, name: 'setMasterGain', reason: GAIN_MISMATCH },
        ]);

        const swappedMasterFirst = bothRoutes('set the master volume to 75% and Vocals to 60%', {
            direct: [
                { name: 'setMasterGain', arguments: { gain: 0.6 } },
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
            ],
            compiled: [masterItem('master', { gain: 0.6 }), trackItem('vocals', vocals, { gain: 0.75 })],
            targetIds: [master.id, vocals.id],
        });
        expect(swappedMasterFirst.direct.actions).toEqual([]);
        expect(swappedMasterFirst.direct.rejections).toEqual([
            { index: 0, name: 'setMasterGain', reason: GAIN_MISMATCH },
            { index: 1, name: 'setTrackGain', reason: GAIN_MISMATCH },
        ]);
        expect(swappedMasterFirst.compiled.actions).toEqual([]);
        expect(swappedMasterFirst.compiled.rejections).toEqual([
            { index: 0, name: 'setMasterGain', reason: GAIN_MISMATCH },
            { index: 1, name: 'setTrackGain', reason: GAIN_MISMATCH },
        ]);

        const wrongForm = directBridge('turn Vocals down 2 dB and the master down 3 dB', [
            { name: 'setTrackGain', arguments: { trackId: vocals.id, deltaDb: -2 } },
            { name: 'setMasterGain', arguments: { gainDb: -3 } },
        ]);
        expect(wrongForm.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, deltaDb: -2 } }]);
        expect(wrongForm.rejections).toEqual([{ index: 1, name: 'setMasterGain', reason: GAIN_DB_MISMATCH }]);

        const trackMasterPercent = bothRoutes('set Vocals volume to 75% and the master to 60%', {
            direct: [
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
                { name: 'setTrackGain', arguments: { trackId: master.id, gain: 0.6 } },
            ],
            compiled: [trackItem('vocals', vocals, { gain: 0.75 }), trackItem('master', master, { gain: 0.6 })],
            targetIds: [vocals.id, master.id],
        });
        expect(trackMasterPercent.direct.actions).toEqual([]);
        expect(trackMasterPercent.direct.rejections).toEqual([
            { index: 0, name: 'setTrackGain', reason: UNGROUNDED },
            { index: 1, name: 'setTrackGain', reason: UNGROUNDED },
        ]);
        expect(trackMasterPercent.compiled.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.75 } },
        ]);
        expect(trackMasterPercent.compiled.rejections).toEqual([
            { index: 1, name: 'setTrackGain', reason: GAIN_MISMATCH },
        ]);

        const trackMasterDb = directBridge('Turn the Kick down 3 dB and the Master up 2 dB.', [
            { name: 'setTrackGain', arguments: { trackId: kick.id, deltaDb: -3 } },
            { name: 'setTrackGain', arguments: { trackId: master.id, deltaDb: 2 } },
        ]);
        expect(trackMasterDb.actions).toEqual([]);
        expect(trackMasterDb.rejections).toEqual([
            { index: 0, name: 'setTrackGain', reason: UNGROUNDED },
            { index: 1, name: 'setTrackGain', reason: UNGROUNDED },
        ]);
    });

    it('keeps referenced fallback out of scope for bare "set Vocals to -6 dB and the master to -3 dB"', () => {
        const result = directBridge('set Vocals to -6 dB and the master to -3 dB', [
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gainDb: -6 } },
            { name: 'setMasterGain', arguments: { gainDb: -3 } },
        ]);
        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([
            { index: 0, name: 'setTrackGain', reason: UNGROUNDED },
            { index: 1, name: 'setMasterGain', reason: UNGROUNDED },
        ]);
    });

    it('rejects percent continuations after a dB switch and split coordinated lists with level verbs or level nouns', () => {
        const vocalsMasterDbDrumsPercent = bothRoutes(
            'set Vocals volume to 75%, the master to -3 dB, and Drums to 60%',
            {
                direct: [
                    { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
                    { name: 'setMasterGain', arguments: { gainDb: -3 } },
                    { name: 'setTrackGain', arguments: { trackId: drums.id, gain: 0.6 } },
                ],
                compiled: [
                    trackItem('vocals', vocals, { gain: 0.75 }),
                    masterItem('master', { gainDb: -3 }),
                    trackItem('drums', drums, { gain: 0.6 }),
                ],
                targetIds: [vocals.id, master.id, drums.id],
            }
        );
        expect(vocalsMasterDbDrumsPercent.direct.actions).toEqual([{ type: 'setMasterGain', payload: { gainDb: -3 } }]);
        expect(vocalsMasterDbDrumsPercent.direct.rejections).toEqual([
            { index: 0, name: 'setTrackGain', reason: UNGROUNDED },
            { index: 2, name: 'setTrackGain', reason: UNGROUNDED },
        ]);
        expect(vocalsMasterDbDrumsPercent.compiled.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.75 } },
            { type: 'setMasterGain', payload: { gainDb: -3 } },
        ]);
        expect(vocalsMasterDbDrumsPercent.compiled.rejections).toEqual([
            { index: 2, name: 'setTrackGain', reason: GAIN_MISMATCH },
        ]);

        const fourItemSwitch = directBridge(
            'set Vocals volume to 75%, Drums to 65%, the master to -3 dB, and Keys to 50%',
            [
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
                { name: 'setTrackGain', arguments: { trackId: drums.id, gain: 0.65 } },
                { name: 'setMasterGain', arguments: { gainDb: -3 } },
                { name: 'setTrackGain', arguments: { trackId: keys.id, gain: 0.5 } },
            ]
        );
        expect(fourItemSwitch.actions).toEqual([{ type: 'setMasterGain', payload: { gainDb: -3 } }]);
        expect(fourItemSwitch.rejections).toEqual([
            { index: 0, name: 'setTrackGain', reason: UNGROUNDED },
            { index: 1, name: 'setTrackGain', reason: UNGROUNDED },
            { index: 3, name: 'setTrackGain', reason: UNGROUNDED },
        ]);

        const masterDrumsDbMasterPercent = directBridge(
            'set the master volume to 75%, Drums to -3 dB, and the master to 60%',
            [
                { name: 'setMasterGain', arguments: { gain: 0.75 } },
                { name: 'setTrackGain', arguments: { trackId: drums.id, gainDb: -3 } },
                { name: 'setMasterGain', arguments: { gain: 0.6 } },
            ]
        );
        expect(masterDrumsDbMasterPercent.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: drums.id, gainDb: -3 } },
        ]);
        expect(masterDrumsDbMasterPercent.rejections).toEqual([
            { index: 0, name: 'setMasterGain', reason: UNGROUNDED },
            { index: 2, name: 'setMasterGain', reason: UNGROUNDED },
        ]);

        const vocalsMasterDbDrumsDb = directBridge(
            'set Vocals volume to 75%, the master to -3 dB, and Drums to -2 dB',
            [
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
                { name: 'setMasterGain', arguments: { gainDb: -3 } },
                { name: 'setTrackGain', arguments: { trackId: drums.id, gainDb: -2 } },
            ]
        );
        expect(vocalsMasterDbDrumsDb.rejections).toEqual([]);
        expect(vocalsMasterDbDrumsDb.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.75 } },
            { type: 'setMasterGain', payload: { gainDb: -3 } },
            { type: 'setTrackGain', payload: { trackId: drums.id, gainDb: -2 } },
        ]);

        const turnDownSplit = directBridge('turn down Vocals and Drums volume to 75% and the master to 60%', [
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
            { name: 'setTrackGain', arguments: { trackId: drums.id, gain: 0.75 } },
            { name: 'setMasterGain', arguments: { gain: 0.6 } },
        ]);
        expect(turnDownSplit.actions).toEqual([]);
        expect(turnDownSplit.rejections).toEqual([
            { index: 0, name: 'setTrackGain', reason: UNGROUNDED },
            { index: 1, name: 'setTrackGain', reason: UNGROUNDED },
            { index: 2, name: 'setMasterGain', reason: UNGROUNDED },
        ]);

        const raiseSplit = bothRoutes('raise Vocals and Drums volume to 75% and the master to 60%', {
            direct: [
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
                { name: 'setTrackGain', arguments: { trackId: drums.id, gain: 0.75 } },
                { name: 'setMasterGain', arguments: { gain: 0.6 } },
            ],
            compiled: [
                trackItem('vocals', vocals, { gain: 0.75 }),
                trackItem('drums', drums, { gain: 0.75 }),
                masterItem('master', { gain: 0.6 }),
            ],
            targetIds: [vocals.id, drums.id, master.id],
        });
        expect(raiseSplit.direct.actions).toEqual([]);
        expect(raiseSplit.direct.rejections).toEqual([
            { index: 0, name: 'setTrackGain', reason: UNGROUNDED },
            { index: 1, name: 'setTrackGain', reason: UNGROUNDED },
            { index: 2, name: 'setMasterGain', reason: UNGROUNDED },
        ]);
        expect(raiseSplit.compiled.actions).toEqual([]);
        expect(raiseSplit.compiled.rejections).toEqual([
            { index: 0, name: 'setTrackGain', reason: UNGROUNDED },
            { index: 1, name: 'setTrackGain', reason: UNGROUNDED },
            { index: 2, name: 'setMasterGain', reason: UNGROUNDED },
        ]);

        const lowerSplit = directBridge('lower Vocals and Drums volume to 75% and the master to 60%', [
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
            { name: 'setTrackGain', arguments: { trackId: drums.id, gain: 0.75 } },
            { name: 'setMasterGain', arguments: { gain: 0.6 } },
        ]);
        expect(lowerSplit.actions).toEqual([]);
        expect(lowerSplit.rejections).toEqual([
            { index: 0, name: 'setTrackGain', reason: UNGROUNDED },
            { index: 1, name: 'setTrackGain', reason: UNGROUNDED },
            { index: 2, name: 'setMasterGain', reason: UNGROUNDED },
        ]);

        const repeatedVolumeNounSplit = directBridge(
            'set Vocals volume and Drums volume to 75% and the master to 60%',
            [
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
                { name: 'setTrackGain', arguments: { trackId: drums.id, gain: 0.75 } },
                { name: 'setMasterGain', arguments: { gain: 0.6 } },
            ]
        );
        expect(repeatedVolumeNounSplit.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.75 } },
            { type: 'setTrackGain', payload: { trackId: drums.id, gain: 0.75 } },
        ]);
        expect(repeatedVolumeNounSplit.rejections).toEqual([{ index: 2, name: 'setMasterGain', reason: UNGROUNDED }]);

        const muteThenSet = directBridge('Mute Vocals and set Drums volume to 75% and the master to 60%', [
            { name: 'muteTrack', arguments: { trackId: vocals.id, muted: true } },
            { name: 'setTrackGain', arguments: { trackId: drums.id, gain: 0.75 } },
            { name: 'setMasterGain', arguments: { gain: 0.6 } },
        ]);
        expect(muteThenSet.rejections).toEqual([]);
        expect(muteThenSet.actions).toEqual([
            { type: 'muteTrack', payload: { trackId: vocals.id, muted: true } },
            { type: 'setTrackGain', payload: { trackId: drums.id, gain: 0.75 } },
            { type: 'setMasterGain', payload: { gain: 0.6 } },
        ]);

        const turnUpThenSet = directBridge('Turn Vocals up 2 dB and set Drums volume to 75% and the master to 60%', [
            { name: 'setTrackGain', arguments: { trackId: vocals.id, deltaDb: 2 } },
            { name: 'setTrackGain', arguments: { trackId: drums.id, gain: 0.75 } },
            { name: 'setMasterGain', arguments: { gain: 0.6 } },
        ]);
        expect(turnUpThenSet.rejections).toEqual([]);
        expect(turnUpThenSet.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, deltaDb: 2 } },
            { type: 'setTrackGain', payload: { trackId: drums.id, gain: 0.75 } },
            { type: 'setMasterGain', payload: { gain: 0.6 } },
        ]);

        const lowerCoordinatedDb = directBridge('lower Vocals and Drums to -6 dB and the master to -3 dB', [
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gainDb: -6 } },
            { name: 'setTrackGain', arguments: { trackId: drums.id, gainDb: -6 } },
            { name: 'setMasterGain', arguments: { gainDb: -3 } },
        ]);
        expect(lowerCoordinatedDb.rejections).toEqual([]);
        expect(lowerCoordinatedDb.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, gainDb: -6 } },
            { type: 'setTrackGain', payload: { trackId: drums.id, gainDb: -6 } },
            { type: 'setMasterGain', payload: { gainDb: -3 } },
        ]);
    });
});
