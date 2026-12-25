import { describe, expect, it } from 'vitest';

import { type ProjectContext } from '../../../models/ProjectContext';
import { compileArbitraryCommandList } from '../../compileArbitraryCommandList';
import { bridgeGroundedLlmToolCalls } from '../bridgeGroundedLlmToolCalls';

type ProjectTrack = ProjectContext['tracks'][number];
type ProviderCalls = Parameters<typeof bridgeGroundedLlmToolCalls>[0]['calls'];
type CompiledItem = Parameters<typeof compileArbitraryCommandList>[0]['calls'][number]['arguments'] extends infer T
    ? T extends { list?: { items?: (infer I)[] } }
        ? I
        : never
    : never;

const REVISION = 'rev-worded-track-level-grounding';

function createTrack({
    id,
    name,
    gain = 0.8,
    kind = 'audio',
    clips = [],
    sends = [],
}: {
    id: string;
    name: string;
    gain?: number;
    kind?: ProjectTrack['kind'];
    clips?: ProjectTrack['clips'];
    sends?: ProjectTrack['sends'];
}): ProjectTrack {
    return {
        id,
        name,
        kind,
        muted: false,
        soloed: false,
        soloSafe: false,
        armed: false,
        gain,
        pan: 0,
        automationMode: 'read',
        outputId: kind === 'master' ? 'hw_out' : 'master',
        clipCount: clips.length,
        deviceCount: 0,
        clips,
        devices: [],
        sends,
    };
}

const vocals = createTrack({
    id: 'track-vocals',
    name: 'Vocals',
    gain: 0.8,
    clips: [{ id: 'clip-verse', name: 'Verse', type: 'audio', startBeat: 0, endBeat: 16, noteCount: 0 }],
    sends: [{ busId: 'bus-reverb', level: 0.5, preFader: false }],
});
const drums = createTrack({ id: 'track-drums', name: 'Drums', gain: 0.8 });
const pad = createTrack({ id: 'track-pad', name: 'Pad', gain: 0.5 });
const reverb = createTrack({ id: 'bus-reverb', name: 'Reverb', gain: 0.8, kind: 'bus' });
const drumVca = createTrack({ id: 'vca-drums', name: 'Drum VCA', gain: 1, kind: 'vca' });
const master = createTrack({ id: 'track-master', name: 'Master', gain: 0.8, kind: 'master' });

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
    tracks: [vocals, drums, pad, reverb, drumVca, master],
    automationLanes: [
        {
            id: 'lane-vocals-volume',
            trackId: 'track-vocals',
            parameterId: 'gain',
            name: 'Gain',
            enabled: true,
            minValue: 0,
            maxValue: 1,
            points: [],
        },
    ],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'mix',
    playheadPosition: 0,
};

const contextWithoutReverbSend: ProjectContext = {
    ...projectContext,
    tracks: projectContext.tracks.map((track) => (track.id === vocals.id ? { ...track, sends: [] } : track)),
};

function bridge(calls: ProviderCalls, prompt: string, context: ProjectContext = projectContext) {
    return bridgeGroundedLlmToolCalls({
        calls,
        prompt,
        context,
        projectRevision: REVISION,
        markerSignatures: [],
        sectionSignatures: [],
    });
}

function compiledBridge(prompt: string, items: CompiledItem[], targetIds: string[]) {
    const compiled = compileArbitraryCommandList({
        context: projectContext,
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
        context: projectContext,
        projectRevision: REVISION,
        prompt,
        sectionSignatures: [],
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

function setTrackGain(trackId: string, gain: number): ProviderCalls {
    return [{ name: 'setTrackGain', arguments: { trackId, gain } }];
}

function setTrackGainDb(trackId: string, gainDb: number): ProviderCalls {
    return [{ name: 'setTrackGain', arguments: { trackId, gainDb } }];
}

describe('non-numeric ambiguous worded level targets', () => {
    it.each([
        ['set Vocals volume to max, Drums to 60%', 0.6],
        ['set Vocals volume to max, Drums to 60%', 0.42],
        ['set the volume to max on Vocals, 60% on Drums', 0.6],
        ['set the volume to max on Vocals, 60% on Drums', 0.42],
        ['set Vocals volume to max', 1],
        ['set Vocals volume at max', 1],
        ['set Vocals volume to maximum', 1],
        ['set Vocals volume at maximum', 1],
        ['set Vocals volume to full', 1],
    ])('refuses ambiguous worded target in "%s" with linear gain %s', (prompt, gain) => {
        const result = bridge(setTrackGain(vocals.id, gain), prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toHaveLength(1);
        expect(result.rejections[0]?.name).toBe('setTrackGain');
    });

    it('keeps grounding "raise Vocals to zero" as gain 1', () => {
        const result = bridge(setTrackGain(vocals.id, 1), 'raise Vocals to zero');

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, gain: 1 } }]);
    });
});

describe('worded numeric level figures and list continuations', () => {
    it('grounds "set Vocals volume to seventy five percent" as 0.75 and refuses unstated values', () => {
        const accepted = bridge(setTrackGain(vocals.id, 0.75), 'set Vocals volume to seventy five percent');
        expect(accepted.rejections).toEqual([]);
        expect(accepted.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.75 } }]);

        for (const wrongGain of [0.05, 0.42, 0.6]) {
            const refused = bridge(setTrackGain(vocals.id, wrongGain), 'set Vocals volume to seventy five percent');
            expect(refused.actions).toEqual([]);
            expect(refused.rejections).toHaveLength(1);
        }
    });

    it('grounds "set Vocals volume to sixty percent" as 0.6 and refuses 0.05', () => {
        const accepted = bridge(setTrackGain(vocals.id, 0.6), 'set Vocals volume to sixty percent');
        expect(accepted.rejections).toEqual([]);
        expect(accepted.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.6 } }]);

        const refused = bridge(setTrackGain(vocals.id, 0.05), 'set Vocals volume to sixty percent');
        expect(refused.actions).toEqual([]);
        expect(refused.rejections).toHaveLength(1);
    });

    it.each([0.05, 0.76, 0.1])('refuses "lower Vocals by five percent" answered with gain %s', (gain) => {
        const result = bridge(setTrackGain(vocals.id, gain), 'lower Vocals by five percent');

        expect(result.actions).toEqual([]);
        expect(result.rejections).toHaveLength(1);
        expect(result.rejections[0]?.reason).toContain('percent change names no single level');
    });

    it('grounds worded percent list continuations and refuses cross-track or unstated figures', () => {
        const listOne = bridge(
            [
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
                { name: 'setTrackGain', arguments: { trackId: drums.id, gain: 0.6 } },
            ],
            'set Vocals volume to seventy five percent, Drums to 60%'
        );
        expect(listOne.rejections).toEqual([]);
        expect(listOne.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.75 } },
            { type: 'setTrackGain', payload: { trackId: drums.id, gain: 0.6 } },
        ]);

        for (const wrongGain of [0.6, 0.42]) {
            const refused = bridge(
                setTrackGain(vocals.id, wrongGain),
                'set Vocals volume to seventy five percent, Drums to 60%'
            );
            expect(refused.actions).toEqual([]);
            expect(refused.rejections).toHaveLength(1);
        }

        const listTwo = bridge(
            [
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.75 } },
                { name: 'setTrackGain', arguments: { trackId: drums.id, gain: 0.6 } },
            ],
            'set the volume to seventy five percent on Vocals, 60% on Drums'
        );
        expect(listTwo.rejections).toEqual([]);
        expect(listTwo.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.75 } },
            { type: 'setTrackGain', payload: { trackId: drums.id, gain: 0.6 } },
        ]);

        const listThreePrompt = 'set Vocals volume to sixty percent and Drums to forty percent';
        const listThreeDirect = bridge(
            [
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.6 } },
                { name: 'setTrackGain', arguments: { trackId: drums.id, gain: 0.4 } },
            ],
            listThreePrompt
        );
        expect(listThreeDirect.rejections).toEqual([]);
        expect(listThreeDirect.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.6 } },
            { type: 'setTrackGain', payload: { trackId: drums.id, gain: 0.4 } },
        ]);

        const listThreeCompiled = compiledBridge(
            listThreePrompt,
            [trackItem('vocals', vocals, { gain: 0.6 }), trackItem('drums', drums, { gain: 0.4 })],
            [vocals.id, drums.id]
        );
        expect(listThreeCompiled.rejections).toEqual([]);
        expect(listThreeCompiled.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.6 } },
            { type: 'setTrackGain', payload: { trackId: drums.id, gain: 0.4 } },
        ]);
    });
});

describe('trailing level self-corrections', () => {
    it.each([
        'set Vocals volume to 50%, no, 40%',
        'lower Vocals, to 50%, actually 40%',
        'lower Vocals to fifty percent, no, forty percent',
    ])('grounds the corrected linear figure (0.4) and refuses the withdrawn figure (0.5) in "%s"', (prompt) => {
        const accepted = bridge(setTrackGain(vocals.id, 0.4), prompt);
        expect(accepted.rejections).toEqual([]);
        expect(accepted.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.4 } }]);

        const refused = bridge(setTrackGain(vocals.id, 0.5), prompt);
        expect(refused.actions).toEqual([]);
        expect(refused.rejections).toHaveLength(1);
    });

    it.each(['lower Vocals to -6 dB, actually -9 dB', 'lower Vocals to minus six dB, actually minus nine dB'])(
        'grounds the corrected decibel figure (-9 dB) and refuses the withdrawn figure (-6 dB) in "%s"',
        (prompt) => {
            const accepted = bridge(setTrackGainDb(vocals.id, -9), prompt);
            expect(accepted.rejections).toEqual([]);
            expect(accepted.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, gainDb: -9 } }]);

            const refused = bridge(setTrackGainDb(vocals.id, -6), prompt);
            expect(refused.actions).toEqual([]);
            expect(refused.rejections).toHaveLength(1);
        }
    );

    it.each(['turn Vocals down 2 dB, actually no', 'turn Vocals down 2 dB - forget that'])(
        'keeps refusing pure retraction "%s" with no replacement figure',
        (prompt) => {
            const result = bridge([{ name: 'setTrackGain', arguments: { trackId: vocals.id, deltaDb: -2 } }], prompt);

            expect(result.actions).toEqual([]);
        }
    );
});

describe('comma-cut amounts and abbreviation periods', () => {
    it.each([
        ['lower Vocals, 5%', 0.05],
        ['lower Vocals, 5%', 0.76],
        ['lower Vocals, not Drums, by 5%', 0.05],
        ['lower Vocals, not Drums, by 5%', 0.76],
        ['lower Vocals by approx. 5%', 0.05],
        ['lower Vocals by approx. 5%', 0.76],
        ['lower Vocals volume and Drums volume by 5%', 0.05],
        ['lower Vocals volume and Drums volume by 5%', 0.76],
        ['lower Vocals volume and Drums volume by 5%', 0.6],
    ])('refuses "%s" answered with gain %s', (prompt, gain) => {
        const result = bridge(setTrackGain(vocals.id, gain), prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toHaveLength(1);
    });
});

describe('non-level percent figures, hedged landings, and pan+level scopes', () => {
    it.each([
        ['lower Vocals 5% at 60% width', 0.6],
        ['lower Vocals 5% at 60% width', 0.05],
        ['lower Vocals 5% to 60% wet', 0.6],
        ['lower Vocals 5% to 60% wet', 0.05],
        ['lower Vocals at 60% width by 5%', 0.6],
        ['lower Vocals at 60% width by 5%', 0.05],
        ['lower Vocals 5% quieter at 60% width', 0.6],
        ['lower Vocals 5% quieter at 60% width', 0.05],
        ['lower Vocals at 25% through by 5%', 0.25],
        ['lower Vocals at 25% through by 5%', 0.05],
    ])('refuses "%s" answered with gain %s', (prompt, gain) => {
        const result = bridge(setTrackGain(vocals.id, gain), prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toHaveLength(1);
    });

    it.each([
        ['change master volume 5% at 60% width', { name: 'setMasterGain', arguments: { gain: 0.6 } }],
        ['change metronome volume 5% at 60% width', { name: 'setMetronomeVolume', arguments: { volume: 0.6 } }],
        [
            'change vca volume on Drum VCA 5% at 60% width',
            { name: 'setTrackGain', arguments: { trackId: drumVca.id, gain: 0.6 } },
        ],
        [
            'set clip gain on Verse 5% at 60% width',
            { name: 'setClipGain', arguments: { clipId: 'clip-verse', gain: 0.6 } },
        ],
        [
            'change send on Vocals to Reverb 5% to 60% wet',
            { name: 'setSend', arguments: { trackId: vocals.id, busId: reverb.id, level: 0.6 } },
        ],
        [
            'add automation point to Gain on Vocals at beat 4 5% at 60% width',
            { name: 'addAutomationPoint', arguments: { laneId: 'lane-vocals-volume', beat: 4, value: 0.6 } },
        ],
    ] as const)('refuses non-level percent binding on "%s"', (prompt, call) => {
        const result = bridge([call], prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toHaveLength(1);
    });

    it('refuses non-level percent binding on addSend', () => {
        const result = bridge(
            [{ name: 'addSend', arguments: { trackId: vocals.id, busId: reverb.id, level: 0.6 } }],
            'send Vocals to Reverb 5% to 60% wet',
            contextWithoutReverbSend
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toHaveLength(1);
    });

    it('grounds hedged landing "lower Vocals volume 80% to about 60%" as 0.6 and refuses 0.8', () => {
        const result = bridge(setTrackGain(vocals.id, 0.6), 'lower Vocals volume 80% to about 60%');

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.6 } }]);

        const refused = bridge(setTrackGain(vocals.id, 0.8), 'lower Vocals volume 80% to about 60%');
        expect(refused.actions).toEqual([]);
        expect(refused.rejections).toHaveLength(1);
    });

    it('still refuses "lower Vocals to about 5% quieter"', () => {
        const result = bridge(setTrackGain(vocals.id, 0.05), 'lower Vocals to about 5% quieter');

        expect(result.actions).toEqual([]);
        expect(result.rejections).toHaveLength(1);
        expect(result.rejections[0]?.reason).toContain('percent change names no single level');
    });

    it('grounds both pan and level in "pan Vocals 20% right after lowering it to 60%" and refuses swapped values', () => {
        const result = bridge(
            [
                { name: 'setTrackPan', arguments: { trackId: vocals.id, pan: 20 } },
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.6 } },
            ],
            'pan Vocals 20% right after lowering it to 60%'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([
            { type: 'setTrackPan', payload: { trackId: vocals.id, pan: 20 } },
            { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.6 } },
        ]);

        const swapped = bridge(
            [
                { name: 'setTrackPan', arguments: { trackId: vocals.id, pan: 60 } },
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.2 } },
            ],
            'pan Vocals 20% right after lowering it to 60%'
        );
        expect(swapped.actions).toEqual([]);
        expect(swapped.rejections).toHaveLength(2);
    });
});

describe('ordinary level requests remain grounded', () => {
    it.each([
        ['lower Vocals because it is five dB too loud', 0.7],
        ['lower Vocals to between fifty and sixty percent', 0.55],
        ['lower Vocals, to 50%, the chorus sounds muddy', 0.5],
        ['raise Vocals to zero', 1],
        ['make Vocals louder', 0.9],
    ])('grounds "%s" with gain %s', (prompt, gain) => {
        const result = bridge(setTrackGain(vocals.id, gain), prompt);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, gain } }]);
    });

    it('grounds "send Drums to the one hundred percent wet Reverb" with level 0.3', () => {
        const result = bridge(
            [{ name: 'addSend', arguments: { trackId: drums.id, busId: reverb.id, level: 0.3 } }],
            'send Drums to the one hundred percent wet Reverb'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([
            {
                type: 'addSend',
                payload: { trackId: drums.id, busId: reverb.id, level: 0.3, expectedAbsent: true },
            },
        ]);
    });
});

describe('review regression coverage for corrections, non-level percents, decimals, and embedded clauses', () => {
    it.each([
        ['turn Vocals down 2 dB, actually 3 dB', -3, 3, -2],
        ['lower Vocals by 2 dB, no, 3 dB', -3, 3, -2],
    ])('preserves relative decibel connector on "%s"', (prompt, acceptedDelta, refusedGainDb, refusedDelta) => {
        const accepted = bridge(
            [{ name: 'setTrackGain', arguments: { trackId: vocals.id, deltaDb: acceptedDelta } }],
            prompt
        );
        expect(accepted.rejections).toEqual([]);
        expect(accepted.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, deltaDb: acceptedDelta } },
        ]);

        const refusedAbs = bridge(setTrackGainDb(vocals.id, refusedGainDb), prompt);
        expect(refusedAbs.actions).toEqual([]);
        expect(refusedAbs.rejections).toHaveLength(1);

        const refusedOld = bridge(
            [{ name: 'setTrackGain', arguments: { trackId: vocals.id, deltaDb: refusedDelta } }],
            prompt
        );
        expect(refusedOld.actions).toEqual([]);
        expect(refusedOld.rejections).toHaveLength(1);
    });

    it.each([
        ['lower Vocals by 5%, actually 10%', [0.1, 0.05]],
        ['lower Vocals to 50%, actually 40% quieter', [0.4, 0.5]],
        ['lower Vocals to 50%, actually by 10%', [0.1, 0.5]],
    ])('keeps refusing relative percent after self-correction in "%s"', (prompt, refusedGains) => {
        for (const gain of refusedGains) {
            const refused = bridge(setTrackGain(vocals.id, gain), prompt);
            expect(refused.actions).toEqual([]);
            expect(refused.rejections).toHaveLength(1);
            expect(refused.rejections[0]?.reason).toContain('percent change names no single level');
        }
    });

    it('replaces ambiguous worded target when a self-correction supplies a figure', () => {
        const accepted = bridge(setTrackGain(vocals.id, 0.4), 'set Vocals volume to max, actually 40%');
        expect(accepted.rejections).toEqual([]);
        expect(accepted.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.4 } }]);

        for (const wrongGain of [0.6, 1]) {
            const refused = bridge(setTrackGain(vocals.id, wrongGain), 'set Vocals volume to max, actually 40%');
            expect(refused.actions).toEqual([]);
            expect(refused.rejections).toHaveLength(1);
        }
    });

    it.each([
        ['set Vocals volume to 50%, no actually 40%', 0.4, 0.5],
        ['set Vocals volume to 50%, wait actually 40%', 0.4, 0.5],
        ['set Vocals volume to 50%, wait no 30%', 0.3, 0.5],
        ['set Vocals volume to 50%, sorry make that 30%', 0.3, 0.5],
        ['set Vocals volume to 50%, actually 40%!', 0.4, 0.5],
    ])('handles stacked correction cues and trailing punctuation in "%s"', (prompt, acceptedGain, refusedGain) => {
        const accepted = bridge(setTrackGain(vocals.id, acceptedGain), prompt);
        expect(accepted.rejections).toEqual([]);
        expect(accepted.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, gain: acceptedGain } },
        ]);

        const refused = bridge(setTrackGain(vocals.id, refusedGain), prompt);
        expect(refused.actions).toEqual([]);
        expect(refused.rejections).toHaveLength(1);
    });

    it('grounds corrected multi-track level lists and refuses withdrawn figures', () => {
        const headCorrectedPrompt = 'set Vocals volume to 50%, actually 40%, Drums to 60%';
        const headAccepted = bridge(
            [
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.4 } },
                { name: 'setTrackGain', arguments: { trackId: drums.id, gain: 0.6 } },
            ],
            headCorrectedPrompt
        );
        expect(headAccepted.rejections).toEqual([]);
        expect(headAccepted.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.4 } },
            { type: 'setTrackGain', payload: { trackId: drums.id, gain: 0.6 } },
        ]);

        const headRefused = bridge(setTrackGain(vocals.id, 0.5), headCorrectedPrompt);
        expect(headRefused.actions).toEqual([]);
        expect(headRefused.rejections).toHaveLength(1);

        const tailCorrectedPrompt = 'set Vocals volume to 50%, Drums to 60%, actually 40%';
        const tailAccepted = bridge(
            [
                { name: 'setTrackGain', arguments: { trackId: vocals.id, gain: 0.5 } },
                { name: 'setTrackGain', arguments: { trackId: drums.id, gain: 0.4 } },
            ],
            tailCorrectedPrompt
        );
        expect(tailAccepted.rejections).toEqual([]);
        expect(tailAccepted.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.5 } },
            { type: 'setTrackGain', payload: { trackId: drums.id, gain: 0.4 } },
        ]);

        const tailRefused = bridge(setTrackGain(drums.id, 0.6), tailCorrectedPrompt);
        expect(tailRefused.actions).toEqual([]);
        expect(tailRefused.rejections).toHaveLength(1);
    });

    it.each([
        'set Vocals volume to 60% right in the middle',
        'set Vocals volume to 60% right after I bounce it',
        'set Vocals volume to 60% right before exporting',
        'set Vocals volume to 60% right off the bat',
    ])('does not treat adverbial "right" as pan in "%s"', (prompt) => {
        const accepted = bridge(setTrackGain(vocals.id, 0.6), prompt);
        expect(accepted.rejections).toEqual([]);
        expect(accepted.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.6 } }]);

        const refused = bridge(setTrackGain(vocals.id, 0.99), prompt);
        expect(refused.actions).toEqual([]);
        expect(refused.rejections).toHaveLength(1);
    });

    it('keeps grounding master volume with adverbial "right in the middle"', () => {
        const result = bridge(
            [{ name: 'setMasterGain', arguments: { gain: 0.5 } }],
            'set master volume to 50% right in the middle'
        );
        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([{ type: 'setMasterGain', payload: { gain: 0.5 } }]);
    });

    it.each([0.99, 0.5])('refuses "set Vocals volume to 50%% wet" answered with linear gain %s', (gain) => {
        const result = bridge(setTrackGain(vocals.id, gain), 'set Vocals volume to 50% wet');
        expect(result.actions).toEqual([]);
        expect(result.rejections).toHaveLength(1);
    });

    it.each([
        ['set Vocals volume to five point five percent', 0.055, 0.05],
        ['set Vocals volume to two point five percent', 0.025, 0.05],
        ['set Vocals volume to twenty five point five percent', 0.255, 0.25],
    ])('grounds worded decimal percent in "%s" as %s and refuses %s', (prompt, acceptedGain, refusedGain) => {
        const accepted = bridge(setTrackGain(vocals.id, acceptedGain), prompt);
        expect(accepted.rejections).toEqual([]);
        expect(accepted.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, gain: acceptedGain } },
        ]);

        const refused = bridge(setTrackGain(vocals.id, refusedGain), prompt);
        expect(refused.actions).toEqual([]);
        expect(refused.rejections).toHaveLength(1);
    });

    it.each([
        ['set Vocals volume to zero point five dB', 0.5, 5],
        ['set Vocals volume to minus two point five dB', -2.5, -5],
    ])('grounds worded decimal decibel in "%s" as %s dB and refuses %s dB', (prompt, acceptedDb, refusedDb) => {
        const accepted = bridge(setTrackGainDb(vocals.id, acceptedDb), prompt);
        expect(accepted.rejections).toEqual([]);
        expect(accepted.actions).toEqual([
            { type: 'setTrackGain', payload: { trackId: vocals.id, gainDb: acceptedDb } },
        ]);

        const refused = bridge(setTrackGainDb(vocals.id, refusedDb), prompt);
        expect(refused.actions).toEqual([]);
        expect(refused.rejections).toHaveLength(1);
    });

    it('does not rewrite "five percent" out of "one hundred and five percent"', () => {
        const refused = bridge(setTrackGain(vocals.id, 0.05), 'set Vocals volume to one hundred and five percent');
        expect(refused.actions).toEqual([]);
        expect(refused.rejections).toHaveLength(1);
    });

    it.each([
        'lower Vocals to between fifty percent and sixty percent',
        'lower Vocals to between 50% and sixty percent',
        'lower Vocals to between 50% and 60%',
    ])('keeps both bounds untouched in "%s" and grounds 0.55', (prompt) => {
        const result = bridge(setTrackGain(vocals.id, 0.55), prompt);
        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.55 } }]);
    });

    it('keeps both signed bounds untouched in "lower Vocals to between minus ten dB and minus five dB"', () => {
        const result = bridge(setTrackGain(vocals.id, 0.5), 'lower Vocals to between minus ten dB and minus five dB');
        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.5 } }]);
    });

    it('handles "make that at 40%" without matching "at" inside "that"', () => {
        const accepted = bridge(setTrackGain(vocals.id, 0.4), 'set Vocals volume to 50%, make that at 40%');
        expect(accepted.rejections).toEqual([]);
        expect(accepted.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.4 } }]);

        const refused = bridge(setTrackGain(vocals.id, 0.5), 'set Vocals volume to 50%, make that at 40%');
        expect(refused.actions).toEqual([]);
        expect(refused.rejections).toHaveLength(1);
    });

    it('grounds "lower Vocals volume 80% to approx. 60%" as 0.6 and refuses 0.8', () => {
        const accepted = bridge(setTrackGain(vocals.id, 0.6), 'lower Vocals volume 80% to approx. 60%');
        expect(accepted.rejections).toEqual([]);
        expect(accepted.actions).toEqual([{ type: 'setTrackGain', payload: { trackId: vocals.id, gain: 0.6 } }]);

        const refused = bridge(setTrackGain(vocals.id, 0.8), 'lower Vocals volume 80% to approx. 60%');
        expect(refused.actions).toEqual([]);
        expect(refused.rejections).toHaveLength(1);
    });

    it('does not ground an embedded level clause that names a different track', () => {
        const result = bridge(setTrackGain(vocals.id, 0.6), 'pan Vocals 20% right after lowering Drums to 60%');
        expect(result.actions).toEqual([]);
        expect(result.rejections).toHaveLength(1);
    });
});
