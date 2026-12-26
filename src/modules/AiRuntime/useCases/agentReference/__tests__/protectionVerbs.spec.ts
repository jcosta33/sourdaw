import { describe, expect, it } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext, type ProjectContextTrack } from '../../../models/ProjectContext';
import { compileArbitraryCommandList } from '../../compileArbitraryCommandList';
import { groundCompiledCommandBatch } from '../../groundCompiledCommandBatch';
import { bridgeGroundedLlmToolCalls } from '../bridgeGroundedLlmToolCalls';
import { clipProtectionReading } from '../clipProtectionReading';
import { getDeviceParameterPromptScope } from '../getDeviceParameterPromptScope';
import { getMaskedInstructionEnd } from '../getMaskedInstructionEnd';
import { findTrackControlRestrictionStarts } from '../groundingStrategies/findTrackControlRestrictionStarts';
import { getPromptClauses } from '../groundingStrategies/getPromptClauses';
import { hasTrackControlRestriction } from '../groundingStrategies/hasTrackControlRestriction';
import { maskProjectReferences } from '../groundingStrategies/maskProjectReferences';
import { readExplicitProtections } from '../readExplicitProtections';
import { refinementClauseReader } from '../refinementClauseReader';
import { refinementProtectionForms } from '../refinementProtectionForms';
import { refinementRequestReading } from '../refinementRequestReading';
import { trackControlProtectionSpans } from '../trackControlProtectionSpans';

registerDeviceEnginePorts();

const { isTrackControlProtectionQualifier, isTrackControlProtectionVerb, stripTrackControlProtectionSpans } =
    trackControlProtectionSpans;

function createTrack(id: string, name: string, overrides: Partial<ProjectContextTrack> = {}): ProjectContextTrack {
    return {
        id,
        name,
        kind: 'audio',
        muted: false,
        soloed: false,
        soloSafe: false,
        armed: false,
        frozen: false,
        gain: 0.8,
        pan: 0,
        automationMode: 'read',
        outputId: 'master',
        clipCount: 0,
        deviceCount: 0,
        clips: [],
        devices: [],
        sends: [],
        ...overrides,
    };
}

const leadClip = {
    id: 'clip-lead',
    name: 'Lead',
    type: 'audio' as const,
    startBeat: 0,
    endBeat: 8,
    gain: 1,
    locked: false,
    noteCount: 0,
};

const riffClip = {
    id: 'clip-riff',
    name: 'Riff',
    type: 'audio' as const,
    startBeat: 8,
    endBeat: 16,
    gain: 1,
    locked: false,
    noteCount: 0,
};

const vocalsTrack = createTrack('track-vocals', 'Vocals', {
    deviceCount: 2,
    devices: [
        {
            id: 'dev-reverb',
            type: 'builtin-reverb',
            name: 'Reverb',
            bypassed: false,
            parameters: [
                {
                    id: 'reverb-decay',
                    name: 'Decay',
                    type: 'float',
                    value: 1.5,
                    minValue: 0.1,
                    maxValue: 10,
                    unit: 's',
                },
                { id: 'reverb-mix', name: 'Mix', type: 'float', value: 25, minValue: 0, maxValue: 100, unit: '%' },
            ],
        },
        {
            id: 'dev-gate',
            type: 'builtin-gate',
            name: 'Gate',
            bypassed: false,
            parameters: [
                { id: 'gate-hold', name: 'Hold', type: 'float', value: 10, minValue: 0, maxValue: 500, unit: 'ms' },
                {
                    id: 'gate-threshold',
                    name: 'Threshold',
                    type: 'float',
                    value: -30,
                    minValue: -60,
                    maxValue: 0,
                    unit: 'dB',
                },
            ],
        },
    ],
});
const guitarTrack = createTrack('track-guitar', 'Guitar', {
    clipCount: 2,
    clips: [leadClip, riffClip],
});
const drumsTrack = createTrack('track-drums', 'Drums');
const bassTrack = createTrack('track-bass', 'Bass');
const keysTrack = createTrack('track-keys', 'Keys');

const context: ProjectContext = {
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
    tracks: [vocalsTrack, guitarTrack, drumsTrack, bassTrack, keysTrack],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'mix',
    playheadPosition: 0,
};

const ALL_VERBS = [
    'leave',
    'leaving',
    'keep',
    'keeping',
    'preserve',
    'preserving',
    'retain',
    'retaining',
    'hold',
    'holding',
    'maintain',
    'maintaining',
    'protect',
    'protecting',
] as const;

const EXTENDED_CLOSED_VERBS = ['hold', 'holding', 'maintain', 'maintaining'] as const;

const ALL_CLOSERS = [
    'unchanged',
    'untouched',
    'the same',
    'as is',
    'as it is',
    'as they are',
    'as it was',
    'as they were',
    'as proposed',
    'the way it is',
    'intact',
    'locked',
    'frozen',
    'fixed',
    'safe',
] as const;

describe('getDeviceParameterPromptScope shared protection verbs', () => {
    it.each(ALL_VERBS)('reads %s identically to keep for device parameter protection', (verb) => {
        const prompt = `set the Vocals Reverb decay to 2 s and ${verb} the Reverb mix unchanged`;
        const expected = getDeviceParameterPromptScope(
            'set the Vocals Reverb decay to 2 s and keep the Reverb mix unchanged',
            context
        );

        expect(getDeviceParameterPromptScope(prompt, context)).toEqual(expected);
        expect(expected).toMatchObject({
            assignments: [{ parameter: { id: 'reverb-decay' }, value: 2 }],
            device: { id: 'dev-reverb' },
            protectedParameters: [{ id: 'reverb-mix' }],
            track: { id: 'track-vocals' },
        });
    });

    it.each(['leave', 'keep', 'preserve', 'retain', 'hold', 'maintain', 'protect'])(
        'skips the hold parameter noun before splitting on %s',
        (verb) => {
            const prompt = `set the Vocals Gate hold to 20 ms and ${verb} the threshold unchanged`;

            expect(getDeviceParameterPromptScope(prompt, context)).toMatchObject({
                assignments: [{ parameter: { id: 'gate-hold' }, value: 20 }],
                device: { id: 'dev-gate' },
                protectedParameters: [{ id: 'gate-threshold' }],
                track: { id: 'track-vocals' },
            });
        }
    );

    it.each([
        'set the hold to 20 ms',
        'set the Vocals Gate hold to 20 ms',
        'set the Vocals Gate hold to 20 ms and keep the hold unchanged',
        'set the Vocals Gate hold to 9999 ms and leave the threshold unchanged',
        'set the Vocals Gate hold to 20 ms and maintain the threshold',
    ])('returns null for %s', (prompt) => {
        expect(getDeviceParameterPromptScope(prompt, context)).toBeNull();
    });
});

describe('hasTrackControlRestriction and findTrackControlRestrictionStarts', () => {
    it.each([
        ['protect the Vocals, lower Guitar 2 dB', 'protect'],
        ['lower Guitar 2 dB, protecting the Vocals', 'protecting'],
        ['lower Guitar 2 dB and protect the Vocals', 'protect'],
        ['lower Guitar 2 dB; please protect the Vocals', 'protect'],
        ['lower Guitar 2 dB while protecting the Vocals', 'protecting'],
    ])('detects clause-opening protect in "%s" at the exact verb index', (prompt, verb) => {
        expect(hasTrackControlRestriction(prompt)).toBe(true);
        expect(findTrackControlRestrictionStarts(prompt)).toEqual([prompt.indexOf(verb)]);
    });

    it.each(EXTENDED_CLOSED_VERBS.flatMap((verb) => ALL_CLOSERS.map((closer) => [verb, closer] as const)))(
        'detects clause-opening %s with closer "%s"',
        (verb, closer) => {
            const prompt = `lower Guitar 2 dB, ${verb} Bass ${closer}`;

            expect(hasTrackControlRestriction(prompt)).toBe(true);
            expect(findTrackControlRestrictionStarts(prompt)).toEqual([prompt.indexOf(verb)]);
        }
    );

    it('detects clause-opening hold/maintain followed by comma or conjunction after a held closer', () => {
        for (const prompt of [
            'maintain Bass safe, lower Guitar 2 dB',
            'maintain Bass safe and lower Guitar 2 dB',
            'hold Drums locked; lower Guitar 2 dB',
            'holding Drums fixed while lowering Guitar 2 dB',
            'maintain Bass completely unchanged and lower Guitar 2 dB',
        ]) {
            expect(hasTrackControlRestriction(prompt)).toBe(true);
            expect(findTrackControlRestrictionStarts(prompt)).toEqual([0]);
        }
    });

    it.each([
        'set the hold to 20 ms',
        'set the Vocals Gate hold to 20 ms',
        'set the Vocals Gate hold to fixed and turn the Guitar down 3 dB',
        'set the hold to fixed',
        'maintain the groove',
        'maintain safe headroom',
        'maintain locked timing',
        'maintain fixed levels',
        'hold the note for two bars',
        'hold Drums locked to the grid, lower Guitar 2 dB',
        'turn the Guitar down 2 dB to maintain safe headroom',
        'add a limiter to protect the Drums',
        'add a limiter protecting the Drums',
        'turn down all tracks and hold Drums',
        'turn down all tracks and maintain Drums',
    ])('does not false-trigger on "%s"', (prompt) => {
        expect(hasTrackControlRestriction(prompt)).toBe(false);
        expect(findTrackControlRestrictionStarts(prompt)).toEqual([]);
    });

    it.each([
        ['set the Vocals Gate hold to 20 ms and leave the threshold unchanged', 'leave'],
        ['keep the hold unchanged and turn the Guitar down 3 dB', 'keep'],
    ])('records only the real protection verb start in "%s"', (prompt, verb) => {
        expect(hasTrackControlRestriction(prompt)).toBe(true);
        expect(findTrackControlRestrictionStarts(prompt)).toEqual([prompt.indexOf(verb)]);
    });
});

describe('refinementProtectionForms shared protection verbs', () => {
    const scope = {
        candidates: refinementRequestReading.candidates(context),
        pendingIds: new Set([guitarTrack.id]),
    };

    const refinementClosers = ALL_CLOSERS.filter((closer) => closer !== 'intact' && closer !== 'as they are');

    it.each(ALL_VERBS.flatMap((verb) => refinementClosers.map((closer) => [verb, closer] as const)))(
        'reads "%s the bass %s" identically to keep',
        (verb, closer) => {
            expect(refinementProtectionForms.read(`${verb} the bass ${closer}`, scope)).toEqual({
                kind: 'protects',
                ids: [bassTrack.id],
                leaveAlone: false,
            });
        }
    );

    it.each(ALL_VERBS)('reads "%s everything else" as rest-of-mix', (verb) => {
        expect(refinementProtectionForms.read(`${verb} everything else`, scope)).toEqual({ kind: 'rest' });
        expect(refinementProtectionForms.readsRestOfMix(`${verb} everything else`)).toBe(true);
    });

    it.each([
        'maintain the groove',
        'hold the note for two bars',
        'set the hold to 20 ms',
        'add a limiter to protect the drums',
        'add a limiter protecting the drums',
    ])('returns null for "%s"', (words) => {
        expect(refinementProtectionForms.read(words, scope)).toBeNull();
    });
});

describe('trackControlProtectionSpans', () => {
    const tracks = [guitarTrack, vocalsTrack, drumsTrack, bassTrack];

    it.each(ALL_VERBS)('recognizes %s as a track-control protection verb', (verb) => {
        expect(isTrackControlProtectionVerb(`${verb} drums`)).toBe(true);
    });

    it.each([
        ['mute Guitar and hold Drums unchanged', 'mute Guitar and'],
        ['mute Guitar and maintain Bass unchanged', 'mute Guitar and'],
        ['mute Guitar, protecting Vocals', 'mute Guitar,'],
        ['mute Guitar and protect Vocals', 'mute Guitar and'],
    ])('strips clause-opening protection span from "%s"', (prompt, expected) => {
        expect(stripTrackControlProtectionSpans(prompt, tracks)).toBe(expected);
    });

    it.each([
        'set the gate hold to fixed and turn the Guitar down 3 dB',
        'set the hold to 20 ms and mute Guitar',
        'turn the Guitar down 2 dB to maintain safe headroom',
        'add a limiter to protect the Drums',
        'add a limiter protecting the Drums',
    ])('preserves ordinary phrasing untouched in "%s"', (prompt) => {
        expect(stripTrackControlProtectionSpans(prompt, tracks)).toBe(prompt);
    });

    it('requires a closing word for hold and maintain qualifiers', () => {
        expect(isTrackControlProtectionQualifier('hold Drums unchanged', tracks)).toBe(true);
        expect(isTrackControlProtectionQualifier('maintain Bass as it was', tracks)).toBe(true);
        expect(isTrackControlProtectionQualifier('protect Vocals', tracks)).toBe(true);
        expect(isTrackControlProtectionQualifier('hold Drums', tracks)).toBe(false);
        expect(isTrackControlProtectionQualifier('maintain Bass', tracks)).toBe(false);
    });
});

describe('clipProtectionReading shared protection verbs', () => {
    it.each(
        ['hold', 'holding', 'maintain', 'maintaining', 'protect', 'protecting'].flatMap((verb) =>
            ALL_CLOSERS.map((closer) => [verb, closer] as const)
        )
    )('protects clip Lead with %s ... %s', (verb, closer) => {
        const prompt = `${verb} clip Lead ${closer} and lower Guitar 2 dB`;
        expect(clipProtectionReading.read(prompt, context)).toEqual({
            clips: [{ id: leadClip.id, name: leadClip.name }],
            complete: true,
            unresolvedMembers: [],
        });
    });

    it('handles intensifiers on closed extended clip protections', () => {
        expect(
            clipProtectionReading.read('hold clip Lead completely unchanged and lower Guitar 2 dB', context)
        ).toEqual({
            clips: [{ id: leadClip.id, name: leadClip.name }],
            complete: true,
            unresolvedMembers: [],
        });
    });

    it.each([
        ['protect clip Lead and lower Guitar 2 dB', leadClip],
        ['protecting clip Lead, lower Guitar 2 dB', leadClip],
        ['preserve clip Lead and rename clip Riff to Hook', leadClip],
        ['preserving clip Lead, rename clip Riff to Hook', leadClip],
        ['lower Guitar 2 dB, preserve clip Lead, please', leadClip],
        ['protect the Riff clip and lower Guitar 2 dB', riffClip],
        ['preserve the Riff clip and lower Guitar 2 dB', riffClip],
    ])('protects the clip named by plain protection "%s"', (prompt, clip) => {
        expect(clipProtectionReading.read(prompt, context)).toEqual({
            clips: [{ id: clip.id, name: clip.name }],
            complete: true,
            unresolvedMembers: [],
        });
    });

    it.each([
        ['protect clip Missing and lower Guitar 2 dB', 'clip Missing'],
        ['preserve clip Missing and rename clip Riff to Hook', 'clip Missing'],
    ])('marks unresolved plain clip protection "%s" incomplete', (prompt, unresolved) => {
        const reading = clipProtectionReading.read(prompt, context);
        expect(reading.clips).toEqual([]);
        expect(reading.complete).toBe(false);
        expect(reading.unresolvedMembers.map((member) => member.text)).toEqual([unresolved]);
    });

    it('keeps plain protect beside a closed keep protection', () => {
        expect(clipProtectionReading.read('protect clip Lead and keep clip Riff unchanged', context)).toEqual({
            clips: [
                { id: leadClip.id, name: leadClip.name },
                { id: riffClip.id, name: riffClip.name },
            ],
            complete: true,
            unresolvedMembers: [],
        });
    });

    it.each([
        'protect the Vocals, lower Guitar 2 dB',
        'rename clip Riff to Hook and protect the Vocals',
        'protect the headroom',
        'preserve the groove',
        'lower Guitar 2 dB and protect the Vocals to be safe',
        'protect the Vocals and have the Bass locked, lower Guitar 2 dB',
        'set the hold to 20 ms',
        'maintain the groove',
        'maintain safe headroom',
        'hold the note for two bars',
        'turn the Guitar down 2 dB to maintain safe headroom',
        'add a limiter to protect the Drums',
        'add a limiter protecting the Drums',
    ])('reads "%s" as complete with no protected clips', (prompt) => {
        expect(clipProtectionReading.read(prompt, context)).toEqual({
            clips: [],
            complete: true,
            unresolvedMembers: [],
        });
    });

    it('reads "the hold" as a member rather than flagging an empty protection clause', () => {
        expect(clipProtectionReading.read('keep the hold unchanged and turn the Guitar down 3 dB', context)).toEqual({
            clips: [],
            complete: false,
            unresolvedMembers: [{ start: 5, end: 13, text: 'the hold' }],
        });
    });

    it('protects a clip literally named Hold without flagging an empty protection clause', () => {
        const holdClip = { ...leadClip, id: 'clip-hold', name: 'Hold' };
        const withHoldClip: ProjectContext = {
            ...context,
            tracks: [vocalsTrack, { ...guitarTrack, clipCount: 3, clips: [leadClip, riffClip, holdClip] }],
        };

        expect(
            clipProtectionReading.read('keep the hold unchanged and turn the Guitar down 3 dB', withHoldClip)
        ).toEqual({
            clips: [{ id: holdClip.id, name: holdClip.name }],
            complete: true,
            unresolvedMembers: [],
        });
    });

    it('finds the right reference offset when a clip name shares text with the protection verb', () => {
        const holdClip = { ...leadClip, id: 'clip-hold-name', name: 'hold' };
        const withHoldClip: ProjectContext = {
            ...context,
            tracks: [vocalsTrack, { ...guitarTrack, clipCount: 3, clips: [leadClip, riffClip, holdClip] }],
        };

        expect(clipProtectionReading.read('hold hold unchanged', withHoldClip)).toEqual({
            clips: [{ id: holdClip.id, name: holdClip.name }],
            complete: true,
            unresolvedMembers: [],
        });
    });

    it.each([
        'hold the Vocals unchanged and lower Guitar 2 dB',
        'hold the Vocals fader unchanged and lower Guitar 2 dB',
        "hold Vocals' pan unchanged and lower Guitar 2 dB",
        'hold fader of Vocals unchanged and lower Guitar 2 dB',
        'turn the Guitar down 3 dB and hold',
    ])('treats track and control references "%s" as complete with no clips', (prompt) => {
        expect(clipProtectionReading.read(prompt, context)).toEqual({
            clips: [],
            complete: true,
            unresolvedMembers: [],
        });
    });

    it('treats tracks named with leading The, control words, or standalone S as track-only and keeps quoted possessives literal', () => {
        const specialContext: ProjectContext = {
            ...context,
            tracks: [
                ...context.tracks,
                createTrack('track-the-strings', 'The Strings'),
                createTrack('track-solo', 'Solo'),
                createTrack('track-bob', 'Bob'),
                createTrack('track-model-s', 'Model S'),
            ],
        };

        for (const prompt of [
            'hold The Strings unchanged and lower Guitar 2 dB',
            'hold The Strings fader unchanged and lower Guitar 2 dB',
            'hold the fader of The Strings unchanged and lower Guitar 2 dB',
            'hold the Solo fader unchanged and lower Guitar 2 dB',
            'hold Model S fader unchanged and lower Guitar 2 dB',
        ]) {
            expect(clipProtectionReading.read(prompt, specialContext)).toEqual({
                clips: [],
                complete: true,
                unresolvedMembers: [],
            });
        }

        const modelOnlyContext: ProjectContext = {
            ...context,
            tracks: [...context.tracks, createTrack('track-model', 'Model')],
        };
        expect(
            clipProtectionReading.read('hold Model S fader unchanged and lower Guitar 2 dB', modelOnlyContext).complete
        ).toBe(false);

        expect(
            clipProtectionReading.read('hold the "Bob\'s" fader unchanged and lower Guitar 2 dB', specialContext)
                .complete
        ).toBe(false);
    });

    it.each([
        'hold unchanged',
        'hold intact',
        'maintain locked',
        'protect untouched',
        'maintain unchanged',
        'protect unchanged',
        'rename Lead to Opening; protect "Lead unchanged',
        'rename Lead to Opening; hold "Lead unchanged',
        'rename Lead to Opening; maintain "Lead unchanged',
    ])('flags empty or unclosed-quote extended protection "%s" incomplete', (prompt) => {
        expect(clipProtectionReading.read(prompt, context).complete).toBe(false);
    });

    it('does not let an unclosed extended verb swallow a later closed protection', () => {
        expect(clipProtectionReading.read('hold Lead and keep Riff unchanged', context)).toEqual({
            clips: [{ id: riffClip.id, name: riffClip.name }],
            complete: true,
            unresolvedMembers: [],
        });
    });
});

describe('Repair Round 1 cross-clause and end-to-end coverage', () => {
    it.each([
        ['hold the note for two bars, lower Guitar 2 dB and keep Vocals unchanged', 'keep'],
        ['maintain the groove, lower Guitar 2 dB and keep Vocals unchanged', 'keep'],
        ['hold Drums locked to the grid, lower Guitar 2 dB and keep Vocals unchanged', 'keep'],
    ])('does not let closed extended verb cross an action clause in "%s"', (prompt, verb) => {
        expect(hasTrackControlRestriction(prompt)).toBe(true);
        expect(findTrackControlRestrictionStarts(prompt)).toEqual([prompt.indexOf(verb)]);
    });

    it('still matches multi-track comma lists on hold/maintain', () => {
        const prompt = 'hold Vocals, Bass unchanged and lower Guitar 2 dB';
        expect(hasTrackControlRestriction(prompt)).toBe(true);
        expect(findTrackControlRestrictionStarts(prompt)).toEqual([0]);
    });

    it.each([
        ['mute Guitar and hold Drums', 'mute Guitar and hold Drums'],
        ['hold the note for two bars and mute Guitar', 'hold the note for two bars and mute Guitar'],
        ['hold Drums locked to the grid and mute Guitar', 'hold Drums locked to the grid and mute Guitar'],
        ['mute Guitar and hold Drums as it was', 'mute Guitar and'],
        ['mute Guitar and hold Drums locked', 'mute Guitar and'],
    ])('requires a closer for hold/maintain in stripTrackControlProtectionSpans: "%s"', (prompt, expected) => {
        expect(stripTrackControlProtectionSpans(prompt, [guitarTrack, drumsTrack])).toBe(expected);
    });

    it.each(['protect the Vocals unchanged and lower Guitar 2 dB', 'hold the Vocals safe please, lower Guitar 2 dB'])(
        'reads track protection and consumes its clause in readExplicitProtections: "%s"',
        (prompt) => {
            const reading = readExplicitProtections(prompt, context);
            expect(reading.protectedTrackIds).toEqual([vocalsTrack.id]);
            expect(reading.resolvedTrackClauses).toHaveLength(1);
            expect(
                prompt.slice(reading.resolvedTrackClauses[0]!.start, reading.resolvedTrackClauses[0]!.end)
            ).toContain('Vocals');
        }
    );

    it('only stops getMaskedInstructionEnd before prepositional phrases with masked project references', () => {
        const catalog = getExecutableAppActionGroundingCatalog();
        const plainPrompt = 'exclude Bass, for now, mute Guitar';
        const plainMasked = maskProjectReferences(plainPrompt, context);
        const plainClauses = getPromptClauses(plainPrompt, plainMasked);
        expect(getMaskedInstructionEnd({ maskedText: plainMasked, clauses: plainClauses, start: 0, catalog })).toBe(
            plainClauses.at(-1)!.start
        );

        const refPrompt = 'protect the Vocals and on Guitar, add a limiter';
        const refMasked = maskProjectReferences(refPrompt, context);
        const refClauses = getPromptClauses(refPrompt, refMasked);
        expect(getMaskedInstructionEnd({ maskedText: refMasked, clauses: refClauses, start: 0, catalog })).toBe(
            refPrompt.indexOf('on Guitar')
        );
    });

    it.each(['hold', 'maintain', 'protect'])('protects Drums end-to-end in refinement removals with %s', (verb) => {
        const initial = groundCompiledCommandBatch({
            toolCalls: [
                { name: 'setTrackGain', arguments: { trackId: bassTrack.id, deltaDb: -2 } },
                { name: 'muteTrack', arguments: { trackId: keysTrack.id, muted: true } },
            ],
            context,
            prompt: 'turn Bass down 2 dB and mute Keys',
            projectRevision: 'rev-round-1',
            workflowCapabilityId: undefined,
            compilerEvidence: undefined,
            selectedCompilations: [],
            transformCommands: [],
            transformTargetIds: [],
            creativeAuthority: undefined,
            providerProposal: null,
        });
        if (initial.status !== 'grounded' || initial.groundingBasis === undefined) {
            throw new Error(`Expected grounded basis: ${initial.status}`);
        }
        const reading = refinementClauseReader.removals({
            text: `${verb} Drums unchanged`,
            basis: initial.groundingBasis,
            context,
        });
        expect(reading.status).toBe('read');
        if (reading.status !== 'read') {
            throw new Error(`Expected read protection, got ${reading.status}`);
        }
        expect(reading.protectedTargets.map((target) => target.id)).toEqual([drumsTrack.id]);
    });

    it.each([
        'protect the Vocals, lower Guitar 2 dB',
        'protect the Vocals unchanged and lower Guitar 2 dB',
        'hold the Vocals unchanged and lower Guitar 2 dB',
    ])('grounds lowering Guitar on both direct and compiled routes: "%s"', (prompt) => {
        const expected = [{ type: 'setTrackGain', payload: { trackId: guitarTrack.id, deltaDb: -2 } }];
        const direct = bridgeGroundedLlmToolCalls({
            calls: [{ name: 'setTrackGain', arguments: { trackId: guitarTrack.id, deltaDb: -2 } }],
            prompt,
            context,
        });
        expect(direct.rejections).toEqual([]);
        expect(direct.actions).toEqual(expected);

        const compiled = compileArbitraryCommandList({
            context,
            revision: 'rev-round-1-bridge',
            calls: [
                {
                    name: 'command.batch.propose',
                    arguments: {
                        plan: {
                            semantic: { classification: 'simple', uncertainty: [] },
                            objective: prompt,
                            constraints: [],
                            scope: {
                                targetIds: [guitarTrack.id],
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
                        list: {
                            schemaVersion: 1,
                            items: [
                                {
                                    id: 'item-0',
                                    name: 'setTrackGain',
                                    arguments: { deltaDb: -2 },
                                    selector: {
                                        targetArgument: 'trackId',
                                        entity: 'track',
                                        where: { name: 'Guitar' },
                                        quantity: { unit: 'targets', exactly: 1 },
                                    },
                                },
                            ],
                        },
                    },
                },
            ],
        });
        if (compiled.status !== 'accepted' || compiled.compilerEvidence === undefined) {
            throw new Error(`Expected admitted compiled list: ${JSON.stringify(compiled)}`);
        }
        const grounded = bridgeGroundedLlmToolCalls({
            calls: compiled.compilerEvidence.commands,
            prompt,
            context,
            projectRevision: 'rev-round-1-bridge',
            compilerEvidence: compiled.compilerEvidence,
        });
        expect(grounded.rejections).toEqual([]);
        expect(grounded.actions).toEqual(expected);
    });

    it('renames clip Riff to Hook while protecting Vocals on both direct and compiled routes', () => {
        const prompt = 'rename clip Riff to Hook and protect the Vocals';
        const expected = [{ type: 'renameClip', payload: { clipId: riffClip.id, name: 'Hook' } }];
        const direct = bridgeGroundedLlmToolCalls({
            calls: [{ name: 'renameClip', arguments: { clipId: riffClip.id, name: 'Hook' } }],
            prompt,
            context,
        });
        expect(direct.rejections).toEqual([]);
        expect(direct.actions).toEqual(expected);

        const compiled = compileArbitraryCommandList({
            context,
            revision: 'rev-round-1-rename',
            calls: [
                {
                    name: 'command.batch.propose',
                    arguments: {
                        plan: {
                            semantic: { classification: 'simple', uncertainty: [] },
                            objective: prompt,
                            constraints: [],
                            scope: {
                                targetIds: [riffClip.id],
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
                        list: {
                            schemaVersion: 1,
                            items: [
                                {
                                    id: 'item-0',
                                    name: 'renameClip',
                                    arguments: { name: 'Hook' },
                                    selector: {
                                        targetArgument: 'clipId',
                                        entity: 'clip',
                                        where: { name: 'Riff' },
                                        quantity: { unit: 'targets', exactly: 1 },
                                    },
                                },
                            ],
                        },
                    },
                },
            ],
        });
        if (compiled.status !== 'accepted' || compiled.compilerEvidence === undefined) {
            throw new Error(`Expected admitted compiled list: ${JSON.stringify(compiled)}`);
        }
        const grounded = bridgeGroundedLlmToolCalls({
            calls: compiled.compilerEvidence.commands,
            prompt,
            context,
            projectRevision: 'rev-round-1-rename',
            compilerEvidence: compiled.compilerEvidence,
        });
        expect(grounded.rejections).toEqual([]);
        expect(grounded.actions).toEqual(expected);
    });
});
