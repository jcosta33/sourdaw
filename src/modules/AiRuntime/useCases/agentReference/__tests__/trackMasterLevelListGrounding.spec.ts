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
                    parameters: [{ id: 'master', name: 'Master', type: 'float', value: 0.8 }],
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
            clips: [{ id: 'clip-drum-take', name: 'Drum Take', type: 'audio', startBeat: 0, durationBeats: 4 }],
        }),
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
        expect(swappedAcrossMaster.rejections).toHaveLength(2);

        const percentToDbTrackTrack = directBridge('set Vocals volume to 75% and Drums to -3 dB', [
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
            { name: 'setTrackGain', arguments: { trackId: drums.id, gainDb: -3 } },
        ]);
        const percentToDbTrackMaster = directBridge('set Vocals volume to 75% and the master to -3 dB', [
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
            { name: 'setMasterGain', arguments: { gainDb: -3 } },
        ]);
        expect(percentToDbTrackMaster.rejections.length).toBe(percentToDbTrackTrack.rejections.length);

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

    it('grounds master continuation while a synth parameter is named Master, refusing setTrackGain on master', () => {
        const result = directBridge(
            'set Vocals volume to 75% and the master to 60%',
            [
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
                { name: 'setMasterGain', arguments: { gain: 0.6 } },
            ],
            projectWithMasterParameter
        );
        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.75 } },
            { type: 'setMasterGain', payload: { gain: 0.6 } },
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
        expect(trackMaster.rejections).toHaveLength(2);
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
        expect(result.rejections).toContainEqual(
            expect.objectContaining({
                name: 'setMasterGain',
                reason: 'Provider action is not grounded in the user request',
            })
        );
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
        expect(acrossReverb.rejections).not.toEqual([]);

        const acrossClip = directBridge(
            'set Vocals volume to -6 dB, Drum Take to -4 dB, and the master to -3 dB',
            [
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gainDb: -6 } },
                { name: 'setMasterGain', arguments: { gainDb: -3 } },
            ],
            projectWithDrumTakeClip
        );
        expect(acrossClip.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, gainDb: -6 } }]);
        expect(acrossClip.rejections).not.toEqual([]);

        const qualifiedDbHead = directBridge('set Vocals volume to -6 dB in the chorus and the master to -3 dB', [
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gainDb: -6 } },
            { name: 'setMasterGain', arguments: { gainDb: -3 } },
        ]);
        expect(qualifiedDbHead.actions).toEqual([]);
        expect(qualifiedDbHead.rejections).not.toEqual([]);

        const qualifiedPercentHead = directBridge('set Vocals volume to 75% in the chorus and the master to 60%', [
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
            { name: 'setMasterGain', arguments: { gain: 0.6 } },
        ]);
        expect(qualifiedPercentHead.actions).toEqual([]);
        expect(qualifiedPercentHead.rejections).not.toEqual([]);

        const interveningAction = directBridge('set Vocals volume to 75%, mute Keys, and the master to 60%', [
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
            { name: 'muteTrack', arguments: { trackId: keys.id, muted: true } },
            { name: 'setMasterGain', arguments: { gain: 0.6 } },
        ]);
        expect(interveningAction.rejections).toContainEqual(
            expect.objectContaining({
                name: 'setMasterGain',
                reason: 'Provider action is not grounded in the user request',
            })
        );

        const mixedDbToPercent = directBridge('set Vocals volume to -6 dB and the master to 60%', [
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gainDb: -6 } },
            { name: 'setMasterGain', arguments: { gain: 0.6 } },
        ]);
        expect(mixedDbToPercent.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, gainDb: -6 } },
        ]);
        expect(mixedDbToPercent.rejections).not.toEqual([]);
    });

    it('rejects swapped values, wrong decibel form, and setTrackGain targeting master', () => {
        const swappedTrackFirst = directBridge('set Vocals volume to 75% and the master to 60%', [
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.6 } },
            { name: 'setMasterGain', arguments: { gain: 0.75 } },
        ]);
        expect(swappedTrackFirst.actions).toEqual([]);
        expect(swappedTrackFirst.rejections).toHaveLength(2);

        const swappedMasterFirst = directBridge('set the master volume to 75% and Vocals to 60%', [
            { name: 'setMasterGain', arguments: { gain: 0.6 } },
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
        ]);
        expect(swappedMasterFirst.actions).toEqual([]);
        expect(swappedMasterFirst.rejections).toHaveLength(2);

        const wrongForm = directBridge('turn Vocals down 2 dB and the master down 3 dB', [
            { name: 'setTrackGain', arguments: { trackId: vocals.id, deltaDb: -2 } },
            { name: 'setMasterGain', arguments: { gainDb: -3 } },
        ]);
        expect(wrongForm.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, deltaDb: -2 } }]);
        expect(wrongForm.rejections).not.toEqual([]);

        const trackMasterPercent = directBridge('set Vocals volume to 75% and the master to 60%', [
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
            { name: 'setTrackGain', arguments: { trackId: master.id, gain: 0.6 } },
        ]);
        expect(trackMasterPercent.actions).toEqual([]);
        expect(trackMasterPercent.rejections).toHaveLength(2);

        const trackMasterDb = directBridge('Turn the Kick down 3 dB and the Master up 2 dB.', [
            { name: 'setTrackGain', arguments: { trackId: kick.id, deltaDb: -3 } },
            { name: 'setTrackGain', arguments: { trackId: master.id, deltaDb: 2 } },
        ]);
        expect(trackMasterDb.actions).toEqual([]);
        expect(trackMasterDb.rejections).toHaveLength(2);
    });

    it('keeps referenced fallback out of scope for bare "set Vocals to -6 dB and the master to -3 dB"', () => {
        const result = directBridge('set Vocals to -6 dB and the master to -3 dB', [
            { name: 'setTrackGain', arguments: { trackId: vocals.id, gainDb: -6 } },
            { name: 'setMasterGain', arguments: { gainDb: -3 } },
        ]);
        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([
            expect.objectContaining({
                name: 'setTrackGain',
                reason: 'Provider action is not grounded in the user request',
            }),
            expect.objectContaining({
                name: 'setMasterGain',
                reason: 'Provider action is not grounded in the user request',
            }),
        ]);
    });
});
