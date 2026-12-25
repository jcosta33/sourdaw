import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { MIDI_TRANSFORM_IMPLEMENTATIONS } from '#/modules/AiGeneration/useCases';
import {
    clearMidiTransformRegistry,
    getMidiTransformDescriptors,
    registerMidiTransforms,
} from '#/modules/Command/stores';
import { getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';
import { defaultTransportState, timeSignatureMapStore, transportStore } from '#/modules/Transport/stores';

import { type ProjectContext, type ProjectContextClip, type ProjectContextTrack } from '../../../models/ProjectContext';
import { groundCompiledCommandBatch } from '../../groundCompiledCommandBatch';
import { bridgeGroundedLlmToolCalls } from '../bridgeGroundedLlmToolCalls';
import { getValueMismatchReason } from '../groundingStrategies/getValueMismatchReason';

/**
 * A chord add is grounded in the chord's own clause of the request. Every quantity and chord phrase
 * that clause carries must resolve to exactly one argument of the call, in that argument's unit, and a
 * phrase nothing resolves refuses the call. Nothing is ever defaulted.
 */

const song: ProjectContextClip = {
    id: 'clip-song',
    name: 'Song',
    type: 'midi',
    startBeat: 0,
    endBeat: 64,
    gain: 1,
    locked: false,
    noteCount: 4,
};

const lead: ProjectContextTrack = {
    id: 'track-lead',
    name: 'Lead',
    kind: 'midi',
    muted: false,
    soloed: false,
    soloSafe: false,
    armed: false,
    gain: 0.8,
    pan: 0,
    automationMode: 'read',
    outputId: 'master',
    clipCount: 1,
    deviceCount: 0,
    clips: [song],
    devices: [],
    sends: [],
};

const fourFour: ProjectContext = {
    tempo: 120,
    timeSignature: [4, 4],
    isPlaying: false,
    isRecording: false,
    isLooping: false,
    loopStart: 0,
    loopEnd: 0,
    punchInEnabled: false,
    punchInBeat: 0,
    punchOutBeat: 0,
    metronomeEnabled: false,
    metronomeVolume: 0,
    masterGain: 1,
    tracks: [lead],
    selectedTrackId: 'track-lead',
    selectedClipId: 'clip-song',
    selectedClipIds: ['clip-song'],
    activeView: 'arrange',
    playheadPosition: 0,
};
const sixEight: ProjectContext = { ...fourFour, timeSignature: [6, 8] };
const threeFour: ProjectContext = { ...fourFour, timeSignature: [3, 4] };

type ChordArguments = { beat: number; root: number; quality: string; duration?: number };

function call(args: ChordArguments) {
    return { name: 'addChordEvent', arguments: args };
}

type PlannedCall = { name: string; arguments: Record<string, unknown> };

function ground(calls: readonly PlannedCall[], prompt: string, context = fourFour) {
    return bridgeGroundedLlmToolCalls({
        calls: [...calls],
        prompt,
        context,
        markerSignatures: [],
        sectionSignatures: [],
    });
}

function setMeter(
    context: ProjectContext,
    changes: readonly { beat: number; numerator: number; denominator: number }[]
) {
    transportStore.set({
        ...defaultTransportState,
        timeSignatureNumerator: context.timeSignature[0],
        timeSignatureDenominator: context.timeSignature[1],
    });
    timeSignatureMapStore.set({ changes: changes.map((change, index) => ({ id: `change-${index}`, ...change })) });
}

beforeEach(() => {
    setMeter(fourFour, []);
});

afterEach(() => {
    transportStore.set(defaultTransportState);
    timeSignatureMapStore.set({ changes: [] });
});

/** What grounding kept and how it refused the chord calls it was given. */
function observe(calls: readonly ChordArguments[], prompt: string, context = fourFour) {
    const result = ground(calls.map(call), prompt, context);

    return {
        actions: result.actions,
        rejected: result.rejections.length,
        reasons: result.rejections.map((rejection) => rejection.reason),
    };
}

/** What grounding did with the chord when the batch also holds other commands. */
function observeBeside(companions: readonly PlannedCall[], args: ChordArguments, prompt: string, context = fourFour) {
    const result = ground([call(args), ...companions], prompt, context);

    return {
        chordRejected: result.rejections.filter((rejection) => rejection.name === 'addChordEvent').length,
        chordActions: result.actions.filter((action) => action.type === 'addChordEvent'),
    };
}

function refusedAt(argument: string) {
    return { actions: [], reasons: [getValueMismatchReason(argument)] };
}

function refusedEvery(calls: readonly ChordArguments[]) {
    return { actions: [], rejected: calls.length };
}

function refusedWith(reason: string, calls: readonly ChordArguments[]) {
    return { actions: [], rejected: calls.length, reasons: calls.map(() => reason) };
}

function admittedAs(args: ChordArguments) {
    return { actions: [{ type: 'addChordEvent', payload: args }], rejected: 0 };
}

/** The chord is the one action of its kind, carries its own arguments and is never refused. */
function admittedBeside(args: ChordArguments) {
    return { chordRejected: 0, chordActions: [{ type: 'addChordEvent', payload: args }] };
}

describe('a chord add is read from its own clause', () => {
    describe('refuses what the clause does not state for the call', () => {
        it.each([
            {
                label: 'a trailing chord name the call contradicts',
                argument: 'root',
                args: { beat: 8, root: 0, quality: 'major' },
                prompt: 'add a chord at beat 8, F minor',
            },
            {
                label: 'a length worded in beats the call contradicts',
                argument: 'duration',
                args: { beat: 8, root: 0, quality: 'major', duration: 16 },
                prompt: 'add a chord at beat 8, C major, two beats long',
            },
            {
                label: 'the first of two chords asked as one call',
                argument: 'root',
                args: { beat: 8, root: 0, quality: 'minor' },
                prompt: 'add a chord at beat 8, F minor, and a chord at beat 12, C major',
            },
            {
                label: 'a bare figure that is not worded as a length',
                argument: 'duration',
                args: { beat: 8, root: 0, quality: 'major', duration: 2 },
                prompt: 'add a chord at beat 8, C major, 2 beats',
            },
            {
                label: 'a length in bars the call leaves out',
                argument: 'duration',
                args: { beat: 4, root: 0, quality: 'major' },
                prompt: 'add a chord at beat 4, C major, lasting 2 bars',
            },
            {
                label: 'a quality the clause names twice, one of them negated (the clause is unread, so the first part refuses)',
                argument: 'root',
                args: { beat: 4, root: 2, quality: 'minor' },
                prompt: 'add a chord at beat 4, D major, not the D minor from the verse',
            },
            {
                label: 'a bass phrase the reader cannot honour',
                argument: 'root',
                args: { beat: 8, root: 7, quality: 'major' },
                prompt: 'add a chord at beat 8, F major, over the G bass',
            },
            {
                label: 'a length in seconds',
                argument: 'duration',
                args: { beat: 8, root: 0, quality: 'major' },
                prompt: 'add a chord at beat 8, C major, for 2 seconds',
            },
            {
                label: 'a length of half a bar',
                argument: 'duration',
                args: { beat: 8, root: 0, quality: 'major' },
                prompt: 'add a chord at beat 8, C major, for half a bar',
            },
            {
                label: 'a beat written as a beat of a bar',
                argument: 'beat',
                args: { beat: 1, root: 0, quality: 'major' },
                prompt: 'add a chord at beat 1 of bar 5, C major',
            },
        ])('$label', ({ argument, args, prompt }) => {
            expect(observe([args], prompt)).toMatchObject(refusedAt(argument));
        });

        it('refuses a root named only inside a quoted label as an unread clause', () => {
            const args = { beat: 8, root: 0, quality: 'minor' };

            expect(observe([args], 'add a chord at beat 8, minor, on "Keys C"')).toMatchObject(
                refusedWith(OUTSIDE, [args])
            );
        });

        it('refuses a length in bars where the meter is not one over the chord', () => {
            setMeter(fourFour, [{ beat: 2, numerator: 3, denominator: 4 }]);

            const args = { beat: 4, root: 0, quality: 'major', duration: 8 };

            expect(observe([args], 'add a chord at beat 4, C major, lasting 2 bars')).toMatchObject(
                refusedAt('duration')
            );
        });

        it('refuses a length of a bar the call leaves out in a 3/4 project', () => {
            setMeter(threeFour, []);

            const args = { beat: 8, root: 0, quality: 'major' };

            expect(observe([args], 'add a chord at beat 8, C major, for a bar', threeFour)).toMatchObject(
                refusedAt('duration')
            );
        });

        it('refuses a bar position when the transport meter and the context disagree', () => {
            setMeter(sixEight, []);

            const args = { beat: 8, root: 7, quality: 'major' };

            expect(observe([args], 'add a chord at bar 3, G major')).toMatchObject(refusedAt('beat'));
        });
    });

    describe('admits what the clause states for the call', () => {
        it.each([
            {
                label: 'a root and quality stated after the beat',
                args: { beat: 8, root: 5, quality: 'minor' },
                prompt: 'add a chord at beat 8, F minor',
            },
            {
                label: 'a length worded in beats',
                args: { beat: 8, root: 0, quality: 'major', duration: 2 },
                prompt: 'add a chord at beat 8, C major, 2 beats long',
            },
            {
                label: 'a length in bars in a 4/4 project with no meter change',
                args: { beat: 4, root: 0, quality: 'major', duration: 8 },
                prompt: 'add a chord at beat 4, C major, lasting 2 bars',
            },
            {
                label: 'a bar position',
                args: { beat: 8, root: 7, quality: 'major' },
                prompt: 'add a chord at bar 3, G major',
            },
        ])('$label', ({ args, prompt }) => {
            expect(observe([args], prompt)).toMatchObject(admittedAs(args));
        });

        it('reads a length in bars in a 6/8 project with no meter change', () => {
            setMeter(sixEight, []);

            const args = { beat: 4, root: 0, quality: 'major', duration: 6 };

            expect(observe([args], 'add a chord at beat 4, C major, lasting 2 bars', sixEight)).toMatchObject(
                admittedAs(args)
            );
        });

        it('converts a bar position through the meter map', () => {
            setMeter(fourFour, [{ beat: 4, numerator: 3, denominator: 4 }]);

            const args = { beat: 7, root: 7, quality: 'major' };

            expect(observe([args], 'add a chord at bar 3, G major')).toMatchObject(admittedAs(args));
        });

        it('grounds two chords, each in its own clause', () => {
            const result = ground(
                [call({ beat: 8, root: 5, quality: 'minor' }), call({ beat: 12, root: 0, quality: 'major' })],
                'add a chord at beat 8, F minor, and a chord at beat 12, C major'
            );

            expect(result.rejections).toEqual([]);
            expect(result.actions).toMatchObject([
                { type: 'addChordEvent', payload: { beat: 8, root: 5, quality: 'minor' } },
                { type: 'addChordEvent', payload: { beat: 12, root: 0, quality: 'major' } },
            ]);
        });

        it('refuses the second chord given the first chord name', () => {
            const result = ground(
                [call({ beat: 8, root: 5, quality: 'minor' }), call({ beat: 12, root: 5, quality: 'minor' })],
                'add a chord at beat 8, F minor, and a chord at beat 12, C major'
            );

            expect(result.actions).toHaveLength(1);
            expect(result.rejections.map((rejection) => rejection.reason)).toEqual([getValueMismatchReason('root')]);
        });
    });
});

describe('several chords in one clause pair their members in order', () => {
    const LIST = 'Add C, F and G chords at bars 1, 2 and 3';
    const C_AT_BAR_ONE = { beat: 0, root: 0, quality: 'major' };
    const F_AT_BAR_TWO = { beat: 4, root: 5, quality: 'major' };
    const G_AT_BAR_THREE = { beat: 8, root: 7, quality: 'major' };

    it('grounds one call per member', () => {
        const result = ground([call(C_AT_BAR_ONE), call(F_AT_BAR_TWO), call(G_AT_BAR_THREE)], LIST);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toMatchObject([
            { type: 'addChordEvent', payload: C_AT_BAR_ONE },
            { type: 'addChordEvent', payload: F_AT_BAR_TWO },
            { type: 'addChordEvent', payload: G_AT_BAR_THREE },
        ]);
    });

    it('grounds chords that each state their own quality and beat', () => {
        const result = ground(
            [call({ beat: 0, root: 0, quality: 'major' }), call({ beat: 4, root: 5, quality: 'minor' })],
            'add chords C major at beat 0 and F minor at beat 4'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toHaveLength(2);
    });

    it('refuses every call when the members and the positions differ in count', () => {
        const result = ground(
            [call(C_AT_BAR_ONE), call(F_AT_BAR_TWO), call(G_AT_BAR_THREE)],
            'Add C, F and G chords at bars 1 and 2'
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toHaveLength(3);
    });

    it('refuses a call whose root is another member than its position names', () => {
        const result = ground(
            [call(C_AT_BAR_ONE), call({ beat: 4, root: 0, quality: 'major' }), call(G_AT_BAR_THREE)],
            LIST
        );

        expect(result.actions).toHaveLength(2);
        expect(result.rejections.map((rejection) => rejection.reason)).toEqual([getValueMismatchReason('root')]);
    });

    it('refuses a fourth call', () => {
        const result = ground(
            [
                call(C_AT_BAR_ONE),
                call(F_AT_BAR_TWO),
                call(G_AT_BAR_THREE),
                call({ beat: 12, root: 0, quality: 'major' }),
            ],
            LIST
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toHaveLength(4);
    });

    it('refuses a call set that leaves one chord out', () => {
        const result = ground([call(C_AT_BAR_ONE), call(F_AT_BAR_TWO)], LIST);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toHaveLength(2);
    });

    it.each([
        ['a repeated position', 'Add C, F and G chords at bars 1, 2 and 2'],
        ['a length no member can carry', 'Add C, F and G chords at bars 1, 2 and 3 lasting 2 bars'],
        ['a beat and a bar in one list', 'Add C, F and G chords at bars 1, 2 and beat 3'],
    ])('refuses %s', (_label, prompt) => {
        const result = ground([call(C_AT_BAR_ONE), call(F_AT_BAR_TWO), call(G_AT_BAR_THREE)], prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toHaveLength(3);
    });
});

describe('a chord named by its own words starts its clause', () => {
    it.each([
        {
            label: 'a root and quality between the article and the noun',
            args: { beat: 4, root: 0, quality: 'major' },
            prompt: 'Add a C major chord at beat 4',
        },
        {
            label: 'an article that agrees with an F and a bar position',
            args: { beat: 8, root: 5, quality: 'minor' },
            prompt: 'Insert an F minor chord at bar 3',
        },
        {
            label: 'a flat root, a seventh quality and a length',
            args: { beat: 8, root: 10, quality: 'maj7', duration: 2 },
            prompt: 'Add a Bb maj7 chord at beat 8 for 2 beats',
        },
    ])('admits $label', ({ args, prompt }) => {
        expect(observe([args], prompt)).toMatchObject(admittedAs(args));
    });

    it.each([
        {
            label: 'a chord with no root',
            argument: 'root',
            args: { beat: 4, root: 0, quality: 'major' },
            prompt: 'Add a chord at beat 4',
        },
        {
            label: 'a chord with a root and no quality',
            argument: 'quality',
            args: { beat: 4, root: 0, quality: 'major' },
            prompt: 'Add a C chord at beat 4',
        },
    ])('still refuses $label', ({ argument, args, prompt }) => {
        expect(observe([args], prompt)).toMatchObject(refusedAt(argument));
    });

    it.each([
        'Add a C major chord at beat 4 and an F minor chord at beat 8',
        'Add a C major chord at beat 4. Insert an F minor chord at beat 8.',
    ])('splits two such clauses into one chord each: %s', (prompt) => {
        const result = ground(
            [call({ beat: 4, root: 0, quality: 'major' }), call({ beat: 8, root: 5, quality: 'minor' })],
            prompt
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toHaveLength(2);
    });
});

describe('a chord clause is admitted only when every word of it is read', () => {
    const cMajor = { beat: 4, root: 0, quality: 'major' };
    const fMinor = { beat: 8, root: 5, quality: 'minor' };
    const listCalls = [
        { beat: 0, root: 0, quality: 'major' },
        { beat: 4, root: 5, quality: 'major' },
        { beat: 8, root: 7, quality: 'major' },
    ];

    it.each([
        { label: 'a negated add', calls: [cMajor], prompt: "Don't add a C major chord at beat 4" },
        {
            label: 'a negated insert at a bar',
            calls: [{ beat: 8, root: 5, quality: 'minor' }],
            prompt: 'Do not insert an F minor chord at bar 3',
        },
        { label: 'a negated list', calls: listCalls, prompt: 'Never add C, F and G chords at bars 1, 2 and 3' },
    ])('refuses $label', ({ calls, prompt }) => {
        expect(observe(calls, prompt)).toMatchObject(refusedEvery(calls));
    });

    it.each([
        'Add a C major chord at beat 4 and remove an F minor chord at beat 8',
        'Add a C major chord at beat 4 and instead of an F minor chord at beat 8',
        'Add a C major chord at beat 4 and not an F minor chord at beat 8',
    ])('refuses a chord elided after another verb: %s', (prompt) => {
        expect(observe([cMajor, fMinor], prompt)).toMatchObject(refusedEvery([cMajor, fMinor]));
    });

    it.each([
        {
            label: 'a qualifier that changes every member',
            calls: listCalls,
            prompt: 'Add C, F and G chords at bars 1, 2 and 3, all minor',
        },
        {
            label: 'a bass note after the list',
            calls: listCalls,
            prompt: 'Add C, F and G chords at bars 1, 2 and 3 over an E bass',
        },
    ])('refuses a list with $label', ({ calls, prompt }) => {
        expect(observe(calls, prompt)).toMatchObject(refusedEvery(calls));
    });

    it.each([
        {
            label: 'a second list that has no calls',
            calls: [
                { beat: 0, root: 0, quality: 'major' },
                { beat: 4, root: 5, quality: 'major' },
            ],
            prompt: 'Add C and F chords at bars 1 and 2. Add G and A chords at bars 3 and 4.',
        },
        {
            label: 'a chord after the list that has no call',
            calls: listCalls,
            prompt: 'Add C, F and G chords at bars 1, 2 and 3. Then add an A minor chord at bar 4.',
        },
    ])('refuses a chord dropped in a later sentence: $label', ({ calls, prompt }) => {
        expect(observe(calls, prompt)).toMatchObject(refusedEvery(calls));
    });

    it.each([
        { prompt: 'Add a C major chord at the end of bar 2', args: cMajor },
        { prompt: 'Add a C major chord after bar 2', args: cMajor },
        { prompt: 'Add a C major chord at beat 4 twice', args: cMajor },
        {
            prompt: 'Add an F minor chord at beat 4 and another F minor chord afterwards',
            args: { beat: 4, root: 5, quality: 'minor' },
        },
        { prompt: 'Add a C major chord at beat 4 for a whole note', args: cMajor },
        { prompt: 'Add a C major chord at beat 4 until the next chord', args: cMajor },
    ])('refuses words that carry no digit: $prompt', ({ args, prompt }) => {
        expect(observe([args], prompt)).toMatchObject(refusedEvery([args]));
    });

    it('refuses a lone negated quality', () => {
        const args = { beat: 4, root: 0, quality: 'minor' };

        expect(observe([args], 'Add a C chord at beat 4, not minor')).toMatchObject(refusedEvery([args]));
    });

    it('does not read the article a and the word flat as a root', () => {
        const args = { beat: 4, root: 8, quality: 'minor' };

        expect(observe([args], 'Add a chord at beat 4, minor, a flat third')).toMatchObject(refusedEvery([args]));
    });

    it('still reads an A flat root', () => {
        const args = { beat: 4, root: 8, quality: 'major' };

        expect(observe([args], 'Add an A flat major chord at beat 4')).toMatchObject(admittedAs(args));
    });
});

describe('a chord request is admitted only when nothing else of the prompt speaks about chords', () => {
    const cMajor = { beat: 4, root: 0, quality: 'major' };
    const listCalls = [
        { beat: 0, root: 0, quality: 'major' },
        { beat: 4, root: 5, quality: 'major' },
        { beat: 8, root: 7, quality: 'major' },
    ];

    it.each([
        {
            label: 'a second sentence that opens with and',
            calls: [cMajor],
            prompt: 'Add a C major chord at beat 4. And an F minor chord at beat 8.',
        },
        {
            label: 'a second sentence naming a chord with no verb',
            calls: [cMajor],
            prompt: 'Add a C major chord at beat 4. F minor at beat 8.',
        },
        {
            label: 'a chord after a list',
            calls: listCalls,
            prompt: 'Add C, F and G chords at bars 1, 2 and 3. And an A minor chord at bar 4.',
        },
    ])('refuses a chord dropped in a later sentence: $label', ({ calls, prompt }) => {
        expect(observe(calls, prompt)).toMatchObject(refusedEvery(calls));
    });

    it.each([
        { prompt: 'Add a C major chord at beat 4. Make it minor.' },
        { prompt: 'Add a C major chord at beat 4. Make them longer.' },
    ])('refuses a later sentence that changes the chord: $prompt', ({ prompt }) => {
        expect(observe([cMajor], prompt)).toMatchObject(refusedEvery([cMajor]));
    });

    it.each([
        'No need to add a C major chord at beat 4',
        "You can't add a C major chord at beat 4",
        'Add a C major chord at beat 4. Never mind.',
    ])('refuses a request that withdraws or declines the chord: %s', (prompt) => {
        expect(observe([cMajor], prompt)).toMatchObject(refusedEvery([cMajor]));
    });

    it('refuses a length the clause does not state', () => {
        const args = { beat: 8, root: 0, quality: 'major', duration: 4 };

        expect(observe([args], 'add a chord at beat 8, C major')).toMatchObject(refusedEvery([args]));
    });

    it('refuses the member that carries a length the list does not state', () => {
        const result = ground(
            [listCalls[0]!, { ...listCalls[1]!, duration: 4 }, listCalls[2]!].map(call),
            'Add C, F and G chords at bars 1, 2 and 3'
        );

        expect(result.rejections.map((rejection) => rejection.reason)).toEqual([getValueMismatchReason('duration')]);
        expect(result.actions.map((action) => action.payload)).not.toContainEqual(
            expect.objectContaining({ duration: 4 })
        );
    });

    it('admits a chord beside a sentence that opens a catalog command (enable the metronome)', () => {
        expect(
            observeBeside(
                [{ name: 'setMetronomeEnabled', arguments: { enabled: true } }],
                cMajor,
                'Add a C major chord at beat 4. Then enable the metronome.'
            )
        ).toMatchObject(admittedBeside(cMajor));
    });

    it('refuses with the census reason a later sentence that opens no catalog command (turn the metronome on is no catalog phrase)', () => {
        expect(observe([cMajor], 'Add a C major chord at beat 4. Then turn the metronome on.')).toMatchObject(
            refusedWith(OUTSIDE, [cMajor])
        );
    });

    it.each([
        'Add a C major chord at beat 4. Thanks!',
        'Add a C major chord at beat 4. Thank you.',
        'Add a C major chord at beat 4. Cheers',
        'Add a C major chord at beat 4. Sounds good.',
        'Add a C major chord at beat 4. Perfect, thanks!',
    ])('admits a closing courtesy after the chord: %s', (prompt) => {
        expect(observe([cMajor], prompt)).toMatchObject(admittedAs(cMajor));
    });

    it.each([
        'Add a C major chord at beat 4. Actually 8.',
        'Add a C major chord at beat 4. Use bar 3 instead.',
        'Add a C major chord at beat 4. Keep it simple.',
        'Add a C major chord at beat 4. Thanks, but make it minor.',
    ])('refuses with the census reason text that is no closing courtesy: %s', (prompt) => {
        expect(observe([cMajor], prompt)).toMatchObject(refusedWith(OUTSIDE, [cMajor]));
    });

    it('grounds the chord when a later sentence adds a marker', () => {
        expect(
            observeBeside(
                [{ name: 'addMarker', arguments: { beat: 4, name: 'Verse' } }],
                cMajor,
                'Add a C major chord at beat 4. Add a marker at bar 2.'
            )
        ).toMatchObject(admittedBeside(cMajor));
    });

    it.each(['B', 'A', 'B Synth', 'Minor Keys'])(
        'grounds the chord when another command in the sentence names a track called %s',
        (trackName) => {
            const context = { ...fourFour, tracks: [lead, { ...lead, id: 'track-named', name: trackName }] };

            expect(
                observeBeside(
                    [{ name: 'muteTrack', arguments: { trackId: 'track-named', muted: true } }],
                    cMajor,
                    `Add a C major chord at beat 4 and mute track ${trackName}`,
                    context
                )
            ).toMatchObject(admittedBeside(cMajor));
        }
    );

    it('grounds the chord when the request says I need you to add it', () => {
        expect(observe([cMajor], 'I need you to add a C major chord at beat 4')).toMatchObject(admittedAs(cMajor));
    });

    it('refuses the chord when the request says no need to add it', () => {
        expect(observe([cMajor], 'No need to add a C major chord at beat 4')).toMatchObject(refusedEvery([cMajor]));
    });

    it('refuses the chord when a clause of the same sentence says make it louder, since it is ambiguous', () => {
        expect(observe([cMajor], 'Add a C major chord at beat 4 and make it louder')).toMatchObject(
            refusedWith(OUTSIDE, [cMajor])
        );
    });

    it('refuses the chord when a later sentence holds a quality word, even as ordinary speech', () => {
        expect(observe([cMajor], "Add a C major chord at beat 4. That's a major improvement.")).toMatchObject(
            refusedWith(OUTSIDE, [cMajor])
        );
    });
});

const OUTSIDE = 'The request mentions a chord outside the part read for this call';
const WITHDRAWN = 'The request withdraws or negates the chord';
const LIST_UNPAIRED = 'The chord list does not pair exactly with the positions it names';

describe('the text outside the read chord is censused by one rule', () => {
    const cAtZero = { beat: 0, root: 0, quality: 'major' };
    const cMajor = { beat: 4, root: 0, quality: 'major' };
    const listCalls = [
        { beat: 0, root: 0, quality: 'major' },
        { beat: 4, root: 5, quality: 'major' },
        { beat: 8, root: 7, quality: 'major' },
    ];
    const drums = { ...lead, id: 'track-drums', name: 'Drums' };

    it.each([
        { name: 'R1 and make it minor', prompt: 'Add a C major chord at beat 4 and make it minor' },
        { name: 'R2 and make it longer', prompt: 'Add a C major chord at beat 4 and make it longer' },
        { name: 'R3 make that minor', prompt: 'Add a C major chord at beat 4. Make that minor.' },
        { name: 'R4 change the quality', prompt: 'Add a C major chord at beat 4. Change the quality to minor.' },
        { name: 'R5 move that', prompt: 'Add a C major chord at beat 4. Move that to bar 3.' },
    ])('refuses by name a chord changed afterwards: $name', ({ prompt }) => {
        expect(observe([cMajor], prompt)).toMatchObject(refusedWith(OUTSIDE, [cMajor]));
    });

    it.each([
        { name: 'R6 G7 at a beat', prompt: 'Add a C major chord at beat 0. G7 at beat 4.' },
        { name: 'R8 a bare G at a beat', prompt: 'Add a C major chord at beat 0. G at beat 4.' },
    ])('refuses by name a second chord written as shorthand: $name', ({ prompt }) => {
        expect(observe([cAtZero], prompt)).toMatchObject(refusedWith(OUTSIDE, [cAtZero]));
    });

    it('R7 refuses by name a shorthand chord after a list', () => {
        expect(observe(listCalls, 'Add C, F and G chords at bars 1, 2 and 3. Dm at bar 4.')).toMatchObject(
            refusedWith(OUTSIDE, listCalls)
        );
    });

    it('refuses by name shorthand with no chord clause beside another command', () => {
        const args = { beat: 12, root: 2, quality: 'minor' };

        expect(observe([args], 'add Dm at bar 4 and set the Bass to -3 dB')).toMatchObject(
            refusedWith(OUTSIDE, [args])
        );
    });

    it.each([
        'No need to add a C major chord at beat 4',
        "You can't add a C major chord at beat 4",
        'Add a C major chord at beat 4. Never mind.',
    ])('refuses by name a withdrawn chord: %s', (prompt) => {
        expect(observe([cMajor], prompt)).toMatchObject(refusedWith(WITHDRAWN, [cMajor]));
    });

    it('refuses by name a negated list', () => {
        expect(observe(listCalls, 'Never add C, F and G chords at bars 1, 2 and 3')).toMatchObject(
            refusedWith(WITHDRAWN, listCalls)
        );
    });

    it.each([
        'Add C, F and G chords at bars 1, 2 and 3, all minor',
        'Add C, F and G chords at bars 1, 2 and 3 over an E bass',
    ])('refuses by name a list that carries a qualifier: %s', (prompt) => {
        expect(observe(listCalls, prompt)).toMatchObject(refusedWith(LIST_UNPAIRED, listCalls));
    });

    it('A1 grounds a chord beside a marker named B', () => {
        expect(
            observeBeside(
                [{ name: 'addMarker', arguments: { beat: 4, name: 'B' } }],
                cMajor,
                'Add a C major chord at beat 4. Add marker B at bar 2.'
            )
        ).toMatchObject(admittedBeside(cMajor));
    });

    it('A2 grounds a list beside a command on the Drums track', () => {
        const context = { ...fourFour, tracks: [lead, drums] };
        const result = ground(
            [...listCalls.map(call), { name: 'muteTrack', arguments: { trackId: 'track-drums', muted: true } }],
            'Add C, F and G chords at bars 1, 2 and 3 and mute the Drums',
            context
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions.map((action) => action.type)).toEqual([
            'addChordEvent',
            'addChordEvent',
            'addChordEvent',
            'muteTrack',
        ]);
    });

    it('A3 grounds a list beside a marker command', () => {
        const result = ground(
            [...listCalls.map(call), { name: 'addMarker', arguments: { beat: 12, name: 'Verse' } }],
            'Add C, F and G chords at bars 1, 2 and 3 and add a marker at bar 4'
        );

        expect(result.rejections.filter((rejection) => rejection.name === 'addChordEvent')).toEqual([]);
        expect(result.actions.filter((action) => action.type === 'addChordEvent')).toHaveLength(3);
    });

    it('grounds the chord at beat 0 beside a marker command named B', () => {
        const result = bridgeGroundedLlmToolCalls({
            calls: [call(cAtZero), { name: 'addMarker', arguments: { beat: 4, name: 'B' } }],
            prompt: 'add a C major chord at bar 1 and add marker B at bar 2',
            context: fourFour,
            markerSignatures: [],
            sectionSignatures: [],
        });

        expect(result.actions.map((action) => action.type)).toContain('addChordEvent');
        expect(result.rejections.filter((rejection) => rejection.name === 'addChordEvent')).toEqual([]);
    });
});

describe('a request with no chord call is grounded as it was before chords existed', () => {
    const named = (id: string, name: string) => ({ ...lead, id, name });
    const context = {
        ...fourFour,
        tracks: [named('track-a', 'A'), named('track-c', 'C'), named('track-bass', 'Bass')],
    };

    function summarize(calls: readonly { name: string; arguments: Record<string, unknown> }[], prompt: string) {
        const result = bridgeGroundedLlmToolCalls({
            calls: [...calls],
            prompt,
            context,
            markerSignatures: [],
            sectionSignatures: [],
        });
        return { actions: result.actions.map((action) => action.type), rejections: result.rejections.length };
    }

    it('grounds solo track A', () => {
        expect(
            summarize([{ name: 'soloTrack', arguments: { trackId: 'track-a', soloed: true } }], 'solo track A')
        ).toEqual({
            actions: ['soloTrack'],
            rejections: 0,
        });
    });

    it('grounds mute track C', () => {
        expect(
            summarize([{ name: 'muteTrack', arguments: { trackId: 'track-c', muted: true } }], 'mute track C')
        ).toEqual({
            actions: ['muteTrack'],
            rejections: 0,
        });
    });

    it('refuses add marker B at bar 2 as it always did, since the marker is not named', () => {
        expect(summarize([{ name: 'addMarker', arguments: { beat: 4, name: 'B' } }], 'add marker B at bar 2')).toEqual({
            actions: [],
            rejections: 1,
        });
    });

    it('grounds add a marker named B at beat 4', () => {
        expect(
            summarize([{ name: 'addMarker', arguments: { beat: 4, name: 'B' } }], 'add a marker named B at beat 4')
        ).toEqual({ actions: ['addMarker'], rejections: 0 });
    });

    it('refuses an absolute set of the Bass at -6 dB carrying a relative figure as it always did', () => {
        expect(
            summarize(
                [{ name: 'setTrackGain', arguments: { trackId: 'track-bass', deltaDb: -6 } }],
                'set the Bass at -6 dB'
            )
        ).toEqual({ actions: [], rejections: 1 });
    });

    it('grounds turn the Bass down 3 dB', () => {
        expect(
            summarize(
                [{ name: 'setTrackGain', arguments: { trackId: 'track-bass', deltaDb: -3 } }],
                'turn the Bass down 3 dB'
            )
        ).toEqual({ actions: ['setTrackGain'], rejections: 0 });
    });

    it.each(['move the A section to bar 9', 'make a minor tweak to the reverb'])(
        'plans nothing for %s, which no executable command answers',
        (prompt) => {
            expect(summarize([], prompt)).toEqual({ actions: [], rejections: 0 });
        }
    );
});

describe('words about a chord the plan does not hold leave another command as it was', () => {
    const context: ProjectContext = { ...fourFour, tracks: [lead, { ...lead, id: 'track-drums', name: 'Drums' }] };
    const muteLead: PlannedCall = { name: 'muteTrack', arguments: { trackId: 'track-lead', muted: true } };
    const muteDrums: PlannedCall = { name: 'muteTrack', arguments: { trackId: 'track-drums', muted: true } };
    const setTempo: PlannedCall = { name: 'setTempo', arguments: { bpm: 90 } };

    type Grounded = { rejections: readonly unknown[]; actions: readonly string[] };

    function onBridge(planned: PlannedCall, prompt: string): Grounded {
        const result = ground([planned], prompt, context);

        return { rejections: result.rejections, actions: result.actions.map((action) => action.type) };
    }

    function onCompiledBatch(planned: PlannedCall, prompt: string): Grounded {
        const result = groundCompiledCommandBatch({
            toolCalls: [planned],
            context,
            prompt,
            projectRevision: undefined,
            workflowCapabilityId: undefined,
            compilerEvidence: undefined,
            selectedCompilations: [],
            transformCommands: [],
            transformTargetIds: [],
            creativeAuthority: undefined,
            providerProposal: null,
        });
        if (result.status !== 'grounded') {
            return { rejections: [result], actions: [] };
        }

        return { rejections: [], actions: result.actions.map((action) => action.type) };
    }

    describe.each([
        { route: 'bridgeGroundedLlmToolCalls', groundOn: onBridge },
        { route: 'groundCompiledCommandBatch', groundOn: onCompiledBatch },
    ])('through $route', ({ groundOn }) => {
        it.each([
            { prompt: 'Mute Lead. Do not delete clips or add a G chord.', planned: muteLead },
            { prompt: 'Set tempo to 90, but do not mute Lead or add a chord', planned: setTempo },
            { prompt: 'Mute Lead. Please do not rename, delete or add a chord.', planned: muteLead },
            { prompt: 'Never, ever, add a chord. Mute Lead', planned: muteLead },
        ])('grounds "$prompt"', ({ prompt, planned }) => {
            expect(groundOn(planned, prompt)).toEqual({ rejections: [], actions: [planned.name] });
        });

        it('mutes Drums and does not report the G chord the plan leaves out (#8571)', () => {
            expect(groundOn(muteDrums, 'Add G chord at beat 4 and mute Drums')).toEqual({
                rejections: [],
                actions: ['muteTrack'],
            });
        });
    });
});

describe('a mixed plan with a refused chord is refused whole', () => {
    registerDeviceEnginePorts();

    function groundBatch(
        toolCalls: readonly ReturnType<typeof call>[] | readonly { name: string; arguments: Record<string, unknown> }[],
        prompt: string
    ) {
        const bass = { ...lead, id: 'track-bass', name: 'Bass' };
        return groundCompiledCommandBatch({
            toolCalls,
            context: { ...fourFour, tracks: [lead, bass] },
            prompt,
            projectRevision: undefined,
            workflowCapabilityId: undefined,
            compilerEvidence: undefined,
            selectedCompilations: [],
            transformCommands: [],
            transformTargetIds: [],
            creativeAuthority: undefined,
            providerProposal: null,
        });
    }

    it('refuses shorthand chord plus a Bass gain with the chord reason and returns no actions', () => {
        const result = groundBatch(
            [
                call({ beat: 12, root: 2, quality: 'minor' }),
                { name: 'setTrackGain', arguments: { trackId: 'track-bass', deltaDb: -3 } },
            ],
            'add Dm at bar 4 and set the Bass to -3 dB'
        );

        expect(result).toMatchObject({ status: 'rejected' });
        expect(JSON.stringify(result)).toContain(OUTSIDE);
        expect(result).not.toHaveProperty('actions');
    });

    it('refuses a list with an invented length on one member with the chord reason', () => {
        const members = [
            { beat: 0, root: 0, quality: 'major' },
            { beat: 4, root: 5, quality: 'major', duration: 4 },
            { beat: 8, root: 7, quality: 'major' },
        ];
        const result = groundBatch(members.map(call), 'Add C, F and G chords at bars 1, 2 and 3');

        expect(result).toMatchObject({ status: 'rejected' });
        expect(JSON.stringify(result)).toContain(getValueMismatchReason('duration'));
        expect(result).not.toHaveProperty('actions');
    });
});

describe('every part of the prompt outside the read chord is owned', () => {
    const cMajor = { beat: 4, root: 0, quality: 'major' };
    const byName = [OUTSIDE, WITHDRAWN];

    it.each([
        'Add a C major chord at beat 4 and delete it',
        'Add a C major chord at beat 4. Remove it.',
        'Add a C major chord at beat 4. Undo that.',
        'Add a C major chord at beat 4. Nevermind.',
        "Add a C major chord at beat 4. Actually, don't.",
        'Add a C major chord at beat 4 and nudge it a bar later',
        'Add a C major chord at beat 4. Use bar 3 instead.',
        'Add a C major chord at beat 4. Put it at bar 3.',
        'Add a C major chord at beat 4. Actually 8.',
        'Add a C major chord at beat 4. Sorry, bar 3.',
    ])('F1 refuses a chord that is withdrawn or corrected later: %s', (prompt) => {
        const observed = observe([cMajor], prompt);

        expect(observed).toMatchObject(refusedEvery([cMajor]));
        expect(byName).toEqual(expect.arrayContaining(observed.reasons));
    });

    it.each([
        'Add a C major chord at beat 4. G at bar two.',
        'Add a C major chord at beat 4. G at 8.',
        'Add a C major chord at beat 4. G in bar 3.',
        'Add a C major chord at beat 4. Then F and G.',
        'Add a C major chord at beat 4. G7b9 at beat 8.',
        'Add a C major chord at beat 4. Cm7b5 at beat 8.',
        'Add a C major chord at beat 4. C+ at bar 3.',
    ])('F2 refuses a second chord dropped in a later sentence: %s', (prompt) => {
        const observed = observe([cMajor], prompt);

        expect(observed).toMatchObject(refusedEvery([cMajor]));
        expect(byName).toEqual(expect.arrayContaining(observed.reasons));
    });

    it.each([
        { prompt: 'In bar 3, add a C major chord at beat 1', args: { beat: 1, root: 0, quality: 'major' } },
        { prompt: 'Starting at bar 3, add a C major chord at beat 2', args: { beat: 2, root: 0, quality: 'major' } },
        { prompt: 'For 2 bars, add a C major chord at beat 4', args: cMajor },
    ])('F3 refuses a figure that comes before the clause: $prompt', ({ prompt, args }) => {
        const observed = observe([args], prompt);

        expect(observed).toMatchObject(refusedEvery([args]));
        expect(byName).toEqual(expect.arrayContaining(observed.reasons));
    });

    it.each([
        'Please add a C major chord at beat 4',
        'Could you please add a C major chord at beat 4',
        'I need you to add a C major chord at beat 4',
        'Now add a C major chord at beat 4, then',
    ])('keeps admitting a chord whose surrounding words are politeness: %s', (prompt) => {
        expect(observe([cMajor], prompt)).toMatchObject(admittedAs(cMajor));
    });

    describe('the catalog split', () => {
        it('records what a gain beside a chord does', () => {
            const bass = { ...lead, id: 'track-bass', name: 'Bass' };
            const result = bridgeGroundedLlmToolCalls({
                calls: [
                    { name: 'setTrackGain', arguments: { trackId: 'track-bass', deltaDb: -3 } },
                    call({ beat: 4, root: 0, quality: 'major' }),
                ],
                prompt: 'Turn the Bass down 3 dB and add a chord at beat 4, C major',
                context: { ...fourFour, tracks: [lead, bass] },
                markerSignatures: [],
                sectionSignatures: [],
            });

            expect({
                actions: result.actions.map((action) => action.type),
                rejections: result.rejections.length,
            }).toEqual({
                actions: ['setTrackGain', 'addChordEvent'],
                rejections: 0,
            });
        });
    });
});

describe('multi-command requests with add and no chord are unchanged from main', () => {
    const bass = { ...lead, id: 'track-bass', name: 'Bass' };
    const context = { ...fourFour, tracks: [lead, bass] };

    function summarize(calls: readonly { name: string; arguments: Record<string, unknown> }[], prompt: string) {
        const result = bridgeGroundedLlmToolCalls({
            calls: [...calls],
            prompt,
            context,
            markerSignatures: [],
            sectionSignatures: [],
        });
        return { actions: result.actions.map((action) => action.type), rejections: result.rejections.length };
    }

    it('grounds a marker and a new track as main does', () => {
        expect(
            summarize(
                [
                    { name: 'addMarker', arguments: { beat: 8, name: 'Drop' } },
                    { name: 'addTrack', arguments: { name: 'Pad', kind: 'midi', binding: 'pad' } },
                ],
                'add a marker named Drop at beat 8 and add a midi track named Pad'
            )
        ).toEqual({ actions: ['addMarker', 'addTrack'], rejections: 0 });
    });

    it('grounds two markers as main does', () => {
        expect(
            summarize(
                [
                    { name: 'addMarker', arguments: { beat: 4, name: 'Intro' } },
                    { name: 'addMarker', arguments: { beat: 8, name: 'Drop' } },
                ],
                'add a marker named Intro at beat 4 and add a marker named Drop at beat 8'
            )
        ).toEqual({ actions: ['addMarker', 'addMarker'], rejections: 0 });
    });

    it('grounds two new tracks as main does', () => {
        expect(
            summarize(
                [
                    { name: 'addTrack', arguments: { name: 'Pad', kind: 'midi', binding: 'pad' } },
                    { name: 'addTrack', arguments: { name: 'Lead 2', kind: 'midi', binding: 'lead2' } },
                ],
                'add a midi track named Pad and add a midi track named Lead 2'
            )
        ).toEqual({ actions: ['addTrack', 'addTrack'], rejections: 0 });
    });
});

describe('round 7: a segment outside the chord is owned only by a call the batch holds', () => {
    const cMajorAtZero = { beat: 0, root: 0, quality: 'major' };
    const drums = { ...lead, id: 'track-drums', name: 'Drums' };
    const mute = { name: 'muteTrack', arguments: { trackId: 'track-drums', muted: true } };

    function groundWith(
        toolCalls: readonly { name: string; arguments: Record<string, unknown> }[],
        prompt: string,
        context: ProjectContext = { ...fourFour, tracks: [lead, drums] }
    ) {
        return bridgeGroundedLlmToolCalls({
            calls: [...toolCalls],
            prompt,
            context,
            markerSignatures: [],
            sectionSignatures: [],
        });
    }

    it.each([
        {
            id: 'R1',
            prompt: 'Add a C major chord at beat 4 and add a G at beat 8',
            args: { beat: 4, root: 0, quality: 'major' },
        },
        { id: 'R2', prompt: 'Add a C major chord at beat 0 and add another', args: cMajorAtZero },
        { id: 'R3', prompt: 'Add a C major chord at beat 0 and remove the first', args: cMajorAtZero },
        { id: 'R4', prompt: 'Add a C major chord at beat 0 and duplicate the first', args: cMajorAtZero },
        { id: 'R5', prompt: 'Add a C major chord at beat 0 and move the first to beat 8', args: cMajorAtZero },
        { id: 'R6', prompt: 'Add a C major chord at beat 0, make both longer', args: cMajorAtZero },
        { id: 'R8', prompt: 'Add a C major chord at beat 0, "and delete the first"', args: cMajorAtZero },
    ])('$id refuses the chord with the census reason: $prompt', ({ prompt, args }) => {
        const result = groundWith([call(args)], prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections.map((rejection) => rejection.reason)).toEqual([OUTSIDE]);
    });

    it('R7 refuses the whole batch when a mute is followed by a removal of the chord', () => {
        const result = groundBatch(
            [call({ beat: 4, root: 0, quality: 'major' }), mute],
            'Add a C major chord at beat 4 and mute Drums but remove the first'
        );

        expect(result).toMatchObject({ status: 'rejected' });
        expect(JSON.stringify(result)).toContain(OUTSIDE);
        expect(result).not.toHaveProperty('actions');
    });

    it('keeps a mute the batch holds as an owned command beside a chord', () => {
        const result = groundWith(
            [call({ beat: 4, root: 0, quality: 'major' }), mute],
            'Add a C major chord at beat 4 and mute Drums'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions.map((action) => action.type)).toEqual(['addChordEvent', 'muteTrack']);
    });

    it('refuses a command segment the batch does not hold', () => {
        const result = groundWith([call(cMajorAtZero)], 'Add a C major chord at beat 0 and mute Drums');

        expect(result.actions).toEqual([]);
        expect(result.rejections.map((rejection) => rejection.reason)).toEqual([OUTSIDE]);
    });

    it.each([
        'Add a C major chord at beat 4 and mute Drums but add a G at beat 8',
        'Add a C major chord at beat 4 and mute Drums while add a G at beat 8',
        'Add a C major chord at beat 4 and mute Drums, so add a G at beat 8',
        'Add a C major chord at beat 4 and mute Drums plus add a G at beat 8',
        'Add a C major chord at beat 4 and mute Drums also add a G at beat 8',
        'Add a C major chord at beat 4 and mute Drums: add a G at beat 8',
        'Add a C major chord at beat 4 and mute Drums - add a G at beat 8',
        'Add a C major chord at beat 4 and mute Drums (add a G at beat 8)',
    ])('splits a segment at its conjunction, colon, dash or bracket: %s', (prompt) => {
        const result = groundWith([call({ beat: 4, root: 0, quality: 'major' }), mute], prompt);

        expect(result.rejections.map((rejection) => rejection.reason)).toContain(OUTSIDE);
        expect(result.actions.map((action) => action.type)).not.toContain('addChordEvent');
    });

    it('F2 regression: a bare root and position after a command sentence is still unowned', () => {
        const result = groundWith(
            [call({ beat: 4, root: 0, quality: 'major' }), mute],
            'Add a C major chord at beat 4 and mute Drums. G at beat 8.'
        );

        expect(result.rejections.map((rejection) => rejection.reason)).toContain(OUTSIDE);
    });

    it('refuses a quote inside another command beside a chord, a kept over-refusal since round 22', () => {
        const result = groundWith(
            [call(cMajorAtZero), { name: 'addMarker', arguments: { beat: 8, name: 'Drop' } }],
            'Add a C major chord at beat 0 and add a marker named "Drop" at beat 8'
        );

        expect(result.rejections.map((rejection) => rejection.reason)).toContain(OUTSIDE);
    });

    function groundBatch(toolCalls: readonly PlannedCall[], prompt: string) {
        return groundCompiledCommandBatch({
            toolCalls,
            context: { ...fourFour, tracks: [lead, drums] },
            prompt,
            projectRevision: undefined,
            workflowCapabilityId: undefined,
            compilerEvidence: undefined,
            selectedCompilations: [],
            transformCommands: [],
            transformTargetIds: [],
            creativeAuthority: undefined,
            providerProposal: null,
        });
    }

    describe('N1 only the chord event command and the progression transform answer to the word chord', () => {
        beforeEach(() => {
            clearMidiTransformRegistry();
            registerMidiTransforms(MIDI_TRANSFORM_IMPLEMENTATIONS);
        });

        afterEach(() => {
            clearMidiTransformRegistry();
        });

        it('pins every command and transform whose intent phrases hold the word chord', () => {
            const commandPhrases = getExecutableAppActionGroundingCatalog().flatMap((entry) =>
                entry.intentPhrases
                    .filter((phrase) => /\bchords?\b/iu.test(phrase))
                    .map((phrase) => `${entry.actionType}: ${phrase}`)
            );
            const transformPhrases = getMidiTransformDescriptors().flatMap((descriptor) =>
                descriptor.intentPhrases
                    .filter((phrase) => /\bchords?\b/iu.test(phrase))
                    .map((phrase) => `${descriptor.name}: ${phrase}`)
            );

            expect(commandPhrases).toEqual(['addChordEvent: add chord event']);
            expect(transformPhrases).toEqual([
                'chordProgression: chord progression',
                'chordProgression: chord changes',
                'chordProgression: backing chords',
            ]);
        });
    });

    describe('round 8: a segment is owned by another command only whole', () => {
        const bass = { ...lead, id: 'track-bass', name: 'Bass' };
        const bassContext = { ...fourFour, tracks: [lead, drums, bass] };
        const muteBass = { name: 'muteTrack', arguments: { trackId: 'track-bass', muted: true } };
        const setTempo = { name: 'setTempo', arguments: { bpm: 100 } };
        const cAtBar1 = { beat: 0, root: 0, quality: 'major' };

        it('R1 refuses a chord a with-joined segment hides inside a mute', () => {
            const result = groundWith(
                [call(cAtBar1), muteBass],
                'Add a C major chord at bar 1 and mute track Bass with D at bar 3',
                bassContext
            );

            expect(result.actions.map((action) => action.type)).not.toContain('addChordEvent');
            expect(result.rejections.map((rejection) => rejection.reason)).toContain(OUTSIDE);
        });

        it('R2 refuses a chord move an after-joined segment hides inside a tempo change', () => {
            const result = groundWith(
                [call(cAtBar1), setTempo],
                'Add a C major chord at bar 1 and set tempo to 90 after moving C to bar 3'
            );

            expect(result.actions.map((action) => action.type)).not.toContain('addChordEvent');
            expect(result.rejections.map((rejection) => rejection.reason)).toContain(OUTSIDE);
        });

        it.each([
            {
                id: 'R5',
                prompt: 'Add a C major chord at bar 1 and please "also add D minor at bar 3"',
            },
            { id: 'R6', prompt: 'Add a C major chord at bar 1 "then D minor at bar 3"' },
            { id: 'R6b', prompt: 'Add a C major chord at bar 1 for "then D minor at bar 3"' },
        ])('$id refuses a chord whose clause holds a masked quotation: $prompt', ({ prompt }) => {
            const result = groundWith([call(cAtBar1)], prompt);

            expect(result.actions).toEqual([]);
            expect(result.rejections.map((rejection) => rejection.reason)).toEqual([OUTSIDE]);
        });

        it.each([
            'after',
            'before',
            'with',
            'for',
            'or',
            'instead of',
            'except',
            'unless',
            'although',
            'as well as',
            '&',
            '/',
            '|',
        ])('splits a segment at the joiner %s', (joiner) => {
            const result = groundWith(
                [call(cAtBar1), mute],
                `Add a C major chord at bar 1 and mute Drums ${joiner} D at bar 3`
            );

            expect(result.actions.map((action) => action.type)).not.toContain('addChordEvent');
            expect(result.rejections.map((rejection) => rejection.reason)).toContain(OUTSIDE);
        });

        it('splits a segment at the fullwidth comma and full stop', () => {
            expect(
                groundWith([call(cAtBar1), mute], 'Add a C major chord at bar 1 and mute Drums，D at bar 3').rejections
            ).not.toEqual([]);
            expect(
                groundWith([call(cAtBar1), mute], 'Add a C major chord at bar 1 and mute Drums。D at bar 3').rejections
            ).not.toEqual([]);
        });

        it('keeps a time signature in an owned command whole', () => {
            const result = groundWith(
                [call(cAtBar1), { name: 'setTimeSignature', arguments: { numerator: 3, denominator: 4 } }],
                'Add a C major chord at beat 0 and set the time signature to 3/4'
            );

            expect(result.rejections).toEqual([]);
        });

        it('(a) grounds the chord beside a rename to a quoted project track whose name the rename call consumes', () => {
            const result = groundWith(
                [call(cAtBar1), { name: 'renameTrack', arguments: { trackId: 'track-bass', name: 'Lead' } }],
                'Add a C major chord at bar 1 and rename track "Bass" to "Lead"',
                bassContext
            );

            expect(result.rejections).toEqual([]);
            expect(result.actions.map((action) => action.type)).toEqual(['addChordEvent', 'renameTrack']);
        });

        it('(b) grounds the chord beside a rename to a quoted name that is no project track when the rename call consumes it', () => {
            const result = groundWith(
                [call(cAtBar1), { name: 'renameTrack', arguments: { trackId: 'track-bass', name: 'Keys' } }],
                'Add a C major chord at bar 1 and rename track "Bass" to "Keys"',
                bassContext
            );

            expect(result.rejections).toEqual([]);
            expect(result.actions.map((action) => action.type)).toEqual(['addChordEvent', 'renameTrack']);
        });

        describe('round 9: a segment is owned only when every word after the command is an argument word', () => {
            const cAtBeat4 = { beat: 4, root: 0, quality: 'major' };
            const cAtBeat0 = { beat: 0, root: 0, quality: 'major' };

            it.each([
                { id: 'F1', args: cAtBeat4, prompt: 'Add a C major chord at beat 4 and mute Drums when G at beat 8' },
                {
                    id: 'F2',
                    args: cAtBeat0,
                    prompt: 'Add a C major chord at beat 0 and mute Drums when you transpose everything up a tone',
                },
                {
                    id: 'F2b',
                    args: cAtBeat0,
                    prompt: 'Add a C major chord at beat 0 and mute Drums shifting everything a bar later',
                },
            ])('$id refuses the chord with the census reason: $prompt', ({ args, prompt }) => {
                const result = groundWith([call(args), mute], prompt);

                expect(result.actions.map((action) => action.type)).not.toContain('addChordEvent');
                expect(result.rejections.map((rejection) => rejection.reason)).toContain(OUTSIDE);
            });
        });

        describe('G7 observations: a digit-suffixed root is read only beside a chord call', () => {
            const g7 = { beat: 4, root: 7, quality: '7' };

            it('G1 grounds the tempo alone and never notices the G7 it omits', () => {
                const result = groundBatch([setTempo], 'Set tempo to 100 with G7 at bar 2');

                expect(result).toMatchObject({ status: 'grounded', actions: [{ type: 'setTempo' }] });
            });

            it('G2 grounds the tempo alone and never notices the G7 it omits after an add', () => {
                const result = groundBatch([setTempo], 'Add G7 at bar 2 and set tempo to 100');

                expect(result).toMatchObject({ status: 'grounded', actions: [{ type: 'setTempo' }] });
            });

            it('G3 grounds the G7 chord call', () => {
                const result = groundWith([call(g7)], 'Add G7 at bar 2');

                expect(result.rejections).toEqual([]);
                expect(result.actions).toEqual([{ type: 'addChordEvent', payload: g7 }]);
            });

            it('G4 answers an empty batch with the empty status and no rejection', () => {
                expect(groundBatch([], 'Add G7 at bar 2')).toEqual({ status: 'empty' });
            });
        });
    });
});

describe('round 10: a time word in the chord clause the reader does not read makes the clause unreadable', () => {
    const cAtBar3 = { beat: 8, root: 0, quality: 'major' };

    it.each([
        'add a C major chord at bar 3 in the chorus',
        'add a C major chord at bar 3 twice',
        "add a C major chord at bar 3 once it's saved",
        'add a C major chord at bar 3 for two bars',
    ])('refuses the chord with no stated length, never dropping the extra time words: %s', (prompt) => {
        const seen = observe([cAtBar3], prompt);

        expect(seen.actions).toEqual([]);
        expect(seen.reasons).toHaveLength(1);
        expect(seen.reasons[0]).toEqual(expect.any(String));
    });

    it.each([
        'add a C major chord at bar 3 in the chorus',
        'add a C major chord at bar 3 twice',
        "add a C major chord at bar 3 once it's saved",
    ])('refuses the chord even with a length the unread words might suggest: %s', (prompt) => {
        expect(observe([{ ...cAtBar3, duration: 4 }], prompt).actions).toEqual([]);
    });

    describe('the chord readers take their position prepositions from the shared time-position table', () => {
        const members = [
            { beat: 0, root: 0, quality: 'major' },
            { beat: 4, root: 5, quality: 'major' },
            { beat: 8, root: 7, quality: 'major' },
        ];

        it.each(['at', 'on', 'in'])('reads a chord %s bar 3 exactly', (preposition) => {
            expect(observe([cAtBar3], `add a C major chord ${preposition} bar 3`)).toMatchObject(admittedAs(cAtBar3));
        });

        it.each(['at', 'on', 'in'])('reads a chord list %s bars 1, 2 and 3 exactly', (preposition) => {
            expect(observe(members, `Add C, F and G chords ${preposition} bars 1, 2 and 3`)).toMatchObject({
                actions: members.map((payload) => ({ type: 'addChordEvent', payload })),
                rejected: 0,
            });
        });

        it.each(['after', 'before', 'from', 'until'])('refuses a chord placed %s a bar, which is no point', (word) => {
            expect(observe([cAtBar3], `add a C major chord ${word} bar 3`).actions).toEqual([]);
        });
    });

    describe('"for two bars" is the span of two bars in the meter at the chord', () => {
        const prompt = 'add a C major chord at bar 3 for two bars';

        it('grounds the chord in 4/4 only with the eight beats two bars span', () => {
            expect(observe([{ ...cAtBar3, duration: 8 }], prompt)).toMatchObject(
                admittedAs({ ...cAtBar3, duration: 8 })
            );
        });

        it.each([4, 6, 16])('refuses a 4/4 chord of %s beats', (duration) => {
            expect(observe([{ ...cAtBar3, duration }], prompt)).toMatchObject(refusedAt('duration'));
        });

        describe('in 3/4', () => {
            const cAtBar3InThree = { beat: 6, root: 0, quality: 'major' };

            it('grounds the chord with the six beats two bars span', () => {
                setMeter(threeFour, []);

                expect(observe([{ ...cAtBar3InThree, duration: 6 }], prompt, threeFour)).toMatchObject(
                    admittedAs({ ...cAtBar3InThree, duration: 6 })
                );
            });

            it.each([4, 8])('refuses a 3/4 chord of %s beats', (duration) => {
                setMeter(threeFour, []);

                expect(observe([{ ...cAtBar3InThree, duration }], prompt, threeFour)).toMatchObject(
                    refusedAt('duration')
                );
            });

            it('refuses a 3/4 chord that leaves the stated length out', () => {
                setMeter(threeFour, []);

                expect(observe([cAtBar3InThree], prompt, threeFour)).toMatchObject(refusedAt('duration'));
            });
        });
    });
});

describe('round 11: a chord shorthand is a word, a symbol or a loose length word is unread', () => {
    const drums = { ...lead, id: 'track-drums', name: 'Drums' };
    const cAtZero = { beat: 0, root: 0, quality: 'major' };
    const setTempo = { name: 'setTempo', arguments: { bpm: 100 } };
    const muteTrack = { name: 'muteTrack', arguments: { trackId: 'track-drums', muted: true } };

    function groundWith(toolCalls: readonly PlannedCall[], prompt: string) {
        return ground(toolCalls, prompt, { ...fourFour, tracks: [lead, drums] });
    }

    it('R11-1 refuses a chord when a tempo segment hides Am7 after its figure', () => {
        const result = groundWith(
            [call(cAtZero), setTempo],
            'Add a C major chord at beat 0 and set the tempo to 100 Am7'
        );

        expect(result.actions.map((action) => action.type)).not.toContain('addChordEvent');
        expect(result.rejections.map((rejection) => rejection.reason)).toContain(OUTSIDE);
    });

    it('R11-1b refuses a chord when a tempo segment hides Am7 after a figure with its unit', () => {
        const result = groundWith(
            [call(cAtZero), setTempo],
            'Add a C major chord at beat 0 and set tempo to 100 bpm Am7'
        );

        expect(result.actions.map((action) => action.type)).not.toContain('addChordEvent');
        expect(result.rejections.map((rejection) => rejection.reason)).toContain(OUTSIDE);
    });

    it('R11-C still grounds the chord and the tempo when the tempo segment holds only its figure and unit', () => {
        const result = groundWith([call(cAtZero), setTempo], 'Add a C major chord at beat 0 and set tempo to 100 bpm');

        expect(result.rejections).toEqual([]);
        expect(result.actions.map((action) => action.type)).toEqual(['addChordEvent', 'setTempo']);
    });

    it('R11-4 refuses a chord followed by a symbol', () => {
        const observed = observe([{ beat: 4, root: 0, quality: 'major' }], 'Add a C major chord at beat 4 ❌');

        expect(observed.actions).toEqual([]);
        expect(observed.rejected).toBe(1);
    });

    it('R11-5 refuses a chord with a loose length word and no stated duration', () => {
        const observed = observe([{ beat: 4, root: 0, quality: 'major' }], 'Add a C major chord at beat 4, long');

        expect(observed.actions).toEqual([]);
        expect(observed.rejected).toBe(1);
    });

    it('R11-7 refuses a chord when a mute segment hides a chord word after a track number', () => {
        const result = groundWith([call(cAtZero), muteTrack], 'Add a C major chord at beat 0 and mute track 3 chord');

        expect(result.actions.map((action) => action.type)).not.toContain('addChordEvent');
        expect(result.rejections.map((rejection) => rejection.reason)).toContain(OUTSIDE);
    });
});

describe('round 12: a repeated root or quality, a loose position word and a correction are unread', () => {
    it.each([
        { prompt: 'Add a C major chord at beat 4 and C major', args: { beat: 4, root: 0, quality: 'major' } },
        { prompt: 'Add a C major chord at beat 4 and add C major', args: { beat: 4, root: 0, quality: 'major' } },
        { prompt: 'Add a C major chord at bar 1 and then C', args: { beat: 0, root: 0, quality: 'major' } },
    ])('R12-1 refuses a chord the request names a second time: $prompt', ({ prompt, args }) => {
        const observed = observe([args], prompt);

        expect(observed.actions).toEqual([]);
        expect(observed.rejected).toBe(1);
    });

    it('R12-2 refuses a position that "for" introduces and states no length', () => {
        const observed = observe([{ beat: 8, root: 0, quality: 'major' }], 'Add a C major chord for bar 3');

        expect(observed.actions).toEqual([]);
        expect(observed.rejected).toBe(1);
    });

    it('R12-2 control: a chord at bar 3 for 2 beats still grounds with its length', () => {
        const args = { beat: 8, root: 0, quality: 'major', duration: 2 };

        expect(observe([args], 'Add a C major chord at bar 3 for 2 beats')).toMatchObject(admittedAs(args));
    });

    it('R12-4 refuses a chord when a volume change for it stands beside it', () => {
        const result = ground(
            [
                call({ beat: 4, root: 0, quality: 'major' }),
                { name: 'setTrackGain', arguments: { trackId: 'track-lead', gain: 0.5 } },
            ],
            'Add a C major chord at beat 4 and set its volume to 50%'
        );

        expect(result.actions.map((action) => action.type)).not.toContain('addChordEvent');
    });

    it('R12-5 refuses a chord when a marker is named by a bare chord shorthand', () => {
        const result = ground(
            [call({ beat: 0, root: 0, quality: 'major' }), { name: 'addMarker', arguments: { beat: 8, name: 'Am7' } }],
            'Add a C major chord at beat 0 and add marker Am7 at bar 3'
        );

        expect(result.actions.map((action) => action.type)).not.toContain('addChordEvent');
        expect(result.rejections.map((rejection) => rejection.reason)).toContain(
            'The request mentions a chord outside the part read for this call'
        );
    });
});

describe('round 13: a project name that looks like a chord is read as a reference only in a name slot', () => {
    const named = (id: string, name: string) => ({ ...lead, id: `track-${id}`, name });
    const muteTrack = (id: string) => ({ name: 'muteTrack', arguments: { trackId: `track-${id}`, muted: true } });

    function contextOf(...names: string[]): ProjectContext {
        return { ...fourFour, tracks: names.map((name) => named(name.toLowerCase(), name)) };
    }

    function groundBatch(toolCalls: readonly PlannedCall[], prompt: string, context: ProjectContext) {
        return groundCompiledCommandBatch({
            toolCalls,
            context,
            prompt,
            projectRevision: undefined,
            workflowCapabilityId: undefined,
            compilerEvidence: undefined,
            selectedCompilations: [],
            transformCommands: [],
            transformTargetIds: [],
            creativeAuthority: undefined,
            providerProposal: null,
        });
    }

    it.each([
        { prompt: 'Add a C major chord at beat 4. Also G.', track: 'G' },
        { prompt: 'Add a C major chord at beat 4. Then Am.', track: 'Am' },
    ])('R13-1 refuses a chord when a track named $track stands alone after it: $prompt', ({ prompt, track }) => {
        const result = ground([call({ beat: 4, root: 0, quality: 'major' })], prompt, contextOf('Lead', track));

        expect(result.actions.map((action) => action.type)).not.toContain('addChordEvent');
        expect(result.rejections.map((rejection) => rejection.reason)).toContain(OUTSIDE);
    });

    it('R13-2 refuses a chord when a project name follows the mute target outside a name slot', () => {
        const result = ground(
            [call({ beat: 0, root: 0, quality: 'major' }), muteTrack('drums')],
            'Add a C major chord at beat 0 and mute Drums D at bar 3',
            contextOf('Lead', 'Drums', 'D')
        );

        expect(result.actions.map((action) => action.type)).not.toContain('addChordEvent');
    });

    it('control: "Mute the Chords track" grounds the mute alone as on main', () => {
        const result = groundBatch([muteTrack('chords')], 'Mute the Chords track', contextOf('Lead', 'Chords'));

        expect(result).toMatchObject({ status: 'grounded', actions: [{ type: 'muteTrack' }] });
    });

    it('control: a chord beside "mute track B" still grounds with tracks A and B', () => {
        const result = ground(
            [call({ beat: 0, root: 0, quality: 'major' }), muteTrack('b')],
            'Add a C major chord at beat 0 and mute track B',
            contextOf('A', 'B')
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions.map((action) => action.type)).toEqual(['addChordEvent', 'muteTrack']);
    });
});

describe('round 14: a masked name is a slot name only inside or right after its phrase, and a minor key is a root', () => {
    const named = (id: string, name: string) => ({ ...lead, id: `track-${id}`, name });
    const contextOf = (...names: string[]): ProjectContext => ({
        ...fourFour,
        tracks: names.map((name) => named(name.toLowerCase(), name)),
    });
    const cAtZero = { beat: 0, root: 0, quality: 'major' };

    it('R14-1 refuses a chord when a second add hides a chord named G after a clip command', () => {
        const result = ground(
            [
                call(cAtZero),
                {
                    name: 'addClip',
                    arguments: { trackId: 'track-keys', type: 'midi', startBeat: 0, endBeat: 8, name: 'Intro' },
                },
            ],
            'Add a C major chord at beat 0 and add a midi clip named Intro on track Keys from beat 0 to beat 8 add G at beat 12',
            contextOf('Keys', 'G')
        );

        expect(result.actions.map((action) => action.type)).not.toContain('addChordEvent');
    });

    it('R14-1b refuses a chord when an insert hides a chord named G after a meter change', () => {
        const result = ground(
            [call(cAtZero), { name: 'addTimeSignatureChange', arguments: { beat: 8, numerator: 3, denominator: 4 } }],
            'Add a C major chord at beat 0 and add meter change at bar 3 insert G at bar 5',
            contextOf('Lead', 'G')
        );

        expect(result.actions.map((action) => action.type)).not.toContain('addChordEvent');
    });

    it('R14-2 refuses a chord when a quoted project name follows the mute target', () => {
        const result = ground(
            [call(cAtZero), { name: 'muteTrack', arguments: { trackId: 'track-drums', muted: true } }],
            'Add a C major chord at beat 0 and mute Drums "D" at bar 3',
            contextOf('Drums', 'D')
        );

        expect(result.actions.map((action) => action.type)).not.toContain('addChordEvent');
    });

    it('R14-3 refuses a chord whose clause also names a root as a minor key', () => {
        const observed = observe([{ beat: 0, root: 0, quality: 'minor' }], 'Add a C chord at bar 1 in a minor');

        expect(observed.actions).toEqual([]);
        expect(observed.rejected).toBe(1);
    });

    describe('quality-first forms ground when root directly follows on or in', () => {
        it.each([
            { prompt: 'Add a minor chord on D at bar 2', args: { beat: 4, root: 2, quality: 'minor' } },
            { prompt: 'Add a minor seventh on E at beat 3', args: { beat: 3, root: 4, quality: 'min7' } },
            { prompt: 'Add a major chord in C at bar 1', args: { beat: 0, root: 0, quality: 'major' } },
        ])('grounds: $prompt', ({ prompt, args }) => {
            expect(observe([args], prompt)).toMatchObject(admittedAs(args));
        });
    });
});

describe('round 15: a unit word counts only after a figure, a final article is unread, a compound shorthand is a chord', () => {
    const named = (id: string, name: string) => ({ ...lead, id: `track-${id}`, name });
    const contextOf = (...names: string[]): ProjectContext => ({
        ...fourFour,
        tracks: names.map((name) => named(name.toLowerCase(), name)),
    });
    const cAtZero = { beat: 0, root: 0, quality: 'major' };
    const setTempo = { name: 'setTempo', arguments: { bpm: 100 } };
    const muteDrums = { name: 'muteTrack', arguments: { trackId: 'track-drums', muted: true } };
    const markerAt = (name: string) => ({ name: 'addMarker', arguments: { beat: 8, name } });
    const bassGain = (deltaDb: number) => ({ name: 'setTrackGain', arguments: { trackId: 'track-bass', deltaDb } });

    /** Whether the chord call grounded beside the calls, and every reason grounding gave for refusing. */
    function observeChord(calls: readonly PlannedCall[], prompt: string, context: ProjectContext) {
        const result = ground([call(cAtZero), ...calls], prompt, context);

        return {
            chordAdded: result.actions.some((action) => action.type === 'addChordEvent'),
            reasons: result.rejections.map((rejection) => rejection.reason),
        };
    }

    const refusedAsOutside = { chordAdded: false, reasons: expect.arrayContaining([OUTSIDE]) };

    it.each([
        { calls: [setTempo], prompt: 'Add a C major chord at beat 0 and set tempo to 100 Db' },
        { calls: [muteDrums], prompt: 'Add a C major chord at beat 0 and mute Drums Db' },
    ])('R15-1 refuses a chord when a Db follows the command: $prompt', ({ calls, prompt }) => {
        expect(observeChord(calls, prompt, contextOf('Lead', 'Drums'))).toMatchObject(refusedAsOutside);
    });

    it.each([
        { calls: [setTempo], prompt: 'Add a C major chord at beat 0 and set tempo to 100 A' },
        { calls: [muteDrums], prompt: 'Add a C major chord at beat 0 and mute Drums A#' },
    ])('R15-2 refuses a chord when a final A follows the command: $prompt', ({ calls, prompt }) => {
        expect(observeChord(calls, prompt, contextOf('Lead', 'Drums'))).toMatchObject(refusedAsOutside);
    });

    it.each(['Bbm7', 'Ebm7', 'G7sus4', 'Dm7b5'])('R15-3 refuses a chord when marker %s names a chord', (name) => {
        expect(
            observeChord(
                [markerAt(name)],
                `Add a C major chord at beat 0 and add marker ${name} at bar 3`,
                contextOf('Lead')
            )
        ).toMatchObject(refusedAsOutside);
    });

    describe('R15-4 a clip name of four characters is a masked name, never the argument word clip', () => {
        const withClip = (clipName: string | null): ProjectContext => ({
            ...fourFour,
            tracks: [
                {
                    ...named('drums', 'Drums'),
                    clips: clipName === null ? [] : [{ ...song, id: 'clip-gsus', name: clipName }],
                },
            ],
        });

        it('R15-4 refuses a chord when a clip named Gsus follows the mute target', () => {
            expect(
                observeChord([muteDrums], 'Add a C major chord at beat 0 and mute Drums Gsus', withClip('Gsus'))
            ).toMatchObject(refusedAsOutside);
        });

        it('R15-4b refuses a chord when a clip named Gsus follows the tempo figure', () => {
            expect(
                observeChord([setTempo], 'Add a C major chord at beat 0 and set tempo to 100 Gsus', withClip('Gsus'))
            ).toMatchObject(refusedAsOutside);
        });

        it('control: the Drums clip beside a mute keeps its outcome, the chord and the mute refused', () => {
            const result = ground(
                [call(cAtZero), muteDrums],
                'Add a C major chord at beat 0 and mute the Drums clip',
                withClip(null)
            );

            expect(result.actions).toEqual([]);
            expect(result.rejections.map((rejection) => rejection.reason)).toEqual([
                OUTSIDE,
                'Provider action is not grounded in the user request',
            ]);
        });
    });

    describe('controls keep the outcome they had before round 15', () => {
        it('grounds a gain in dB beside a chord', () => {
            const result = ground(
                [bassGain(-3), call({ beat: 4, root: 0, quality: 'major' })],
                'Turn the Bass down 3 dB and add a chord at beat 4, C major',
                contextOf('Lead', 'Bass')
            );

            expect(result.actions.map((action) => action.type)).toEqual(['setTrackGain', 'addChordEvent']);
        });

        it('keeps dB after a figure a unit: 100 dB', () => {
            const result = ground(
                [bassGain(-100), call({ beat: 4, root: 0, quality: 'major' })],
                'Turn the Bass down 100 dB and add a chord at beat 4, C major',
                contextOf('Lead', 'Bass')
            );

            expect({
                actions: result.actions.map((action) => action.type),
                reasons: result.rejections.map((rejection) => rejection.reason),
            }).toEqual({
                actions: ['addChordEvent'],
                reasons: [
                    "A change of -100.0 dB from -1.9 dB lands out of range: -101.9 dB is below this control's floor of -60.0 dB",
                ],
            });
        });

        it('grounds a chord beside a tempo in bpm', () => {
            const result = ground(
                [call(cAtZero), setTempo],
                'Add a C major chord at beat 0 and set tempo to 100 bpm',
                contextOf('Lead')
            );

            expect(result.actions.map((action) => action.type)).toContain('addChordEvent');
        });
    });
});

describe('round 16: a quotation in a chord span, a position preposition and a kind-noun name are read as written', () => {
    const named = (id: string, name: string) => ({ ...lead, id: `track-${id}`, name });
    const contextOf = (...names: string[]): ProjectContext => ({
        ...fourFour,
        tracks: names.map((name) => named(name.toLowerCase(), name)),
    });
    const cAtZero = { beat: 0, root: 0, quality: 'major' };
    const cAtFour = { beat: 4, root: 0, quality: 'major' };
    const muteDrums = { name: 'muteTrack', arguments: { trackId: 'track-drums', muted: true } };

    /** Whether the chord call grounded beside the calls, and every reason grounding gave for refusing. */
    function observeChord(
        chord: ChordArguments,
        calls: readonly PlannedCall[],
        prompt: string,
        context: ProjectContext
    ) {
        const result = ground([call(chord), ...calls], prompt, context);

        return {
            chordAdded: result.actions.some((action) => action.type === 'addChordEvent'),
            reasons: result.rejections.map((rejection) => rejection.reason),
        };
    }

    const refusedAsOutside = { chordAdded: false, reasons: expect.arrayContaining([OUTSIDE]) };

    it.each(['Add a C major chord at beat 4 on "Dm"', 'Add a C major chord at beat 4 "Dm"'])(
        'R16-1 refuses a chord whose span quotes a project name that reads as a chord: %s',
        (prompt) => {
            expect(observeChord(cAtFour, [], prompt, contextOf('Dm'))).toMatchObject(refusedAsOutside);
        }
    );

    it('R16-2 refuses a chord when "in" introduces the key and not the beat', () => {
        expect(observeChord(cAtFour, [], 'Add a chord in C major beat 4', fourFour)).toEqual({
            chordAdded: false,
            reasons: [getValueMismatchReason('beat')],
        });
    });

    it('R16-3 refuses a chord when the mute is a second command after a repeated word', () => {
        expect(
            observeChord(
                cAtZero,
                [muteDrums],
                'Add a C major chord at beat 0 and mute the Drums track again',
                contextOf('Drums')
            )
        ).toMatchObject(refusedAsOutside);
    });

    it('R16-5 refuses a length that only reads once the chord words between "for" and the figure are blanked', () => {
        const result = ground(
            [call({ beat: 4, root: 0, quality: 'major', duration: 8 })],
            'Add a chord for C major 2 bars at beat 4',
            fourFour
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toHaveLength(1);
    });

    it('R16-4 keeps the outcome of a clip named Gsus in a command with no chord', () => {
        const withClip: ProjectContext = {
            ...fourFour,
            tracks: [{ ...named('drums', 'Drums'), clips: [{ ...song, id: 'clip-gsus', name: 'Gsus' }] }],
        };
        const result = ground(
            [{ name: 'muteClip', arguments: { clipId: 'clip-gsus', muted: true } }],
            'Mute the Gsus clip',
            withClip
        );

        expect({
            actions: result.actions.map((action) => action.type),
            reasons: result.rejections.map((rejection) => rejection.reason),
        }).toEqual({ actions: ['muteClip'], reasons: [] });
    });

    describe('controls keep the outcome they had before round 16', () => {
        it('grounds a marker after a chord: add marker B at bar 2', () => {
            const result = ground(
                [call(cAtZero), { name: 'addMarker', arguments: { beat: 4, name: 'B' } }],
                'Add a C major chord at beat 0 and add marker B at bar 2',
                contextOf('Lead')
            );

            expect(result.actions.map((action) => action.type)).toContain('addChordEvent');
        });

        const rootMismatch = { chordAdded: false, reasons: ['Provider value root does not match the user request'] };

        it.each([
            {
                prompt: "Let's add a C major chord at beat 4",
                chord: cAtFour,
                context: fourFour,
                outcome: { chordAdded: true, reasons: [] },
            },
            {
                prompt: "add a C major chord at bar 2, don't change the tempo",
                chord: { beat: 4, root: 0, quality: 'major' },
                context: fourFour,
                outcome: { chordAdded: true, reasons: [] },
            },
            {
                prompt: "add a C major chord on the Keys' track at bar 1",
                chord: cAtZero,
                context: contextOf('Keys'),
                outcome: rootMismatch,
            },
        ])('pins an apostrophe in a chord span: $prompt', ({ prompt, chord, context, outcome }) => {
            expect(observeChord(chord, [], prompt, context)).toMatchObject(outcome);
        });
    });
});

describe('round 17: a mark is read only from a closed set, a quality sits after its root, a position is contiguous', () => {
    const named = (id: string, name: string) => ({ ...lead, id: `track-${id}`, name });
    const drums: ProjectContext = { ...fourFour, tracks: [named('drums', 'Drums')] };
    const muteDrums = { name: 'muteTrack', arguments: { trackId: 'track-drums', muted: true } };

    /** Whether the chord call grounded beside the calls, and every reason grounding gave for refusing. */
    function observeChord(
        chord: ChordArguments,
        calls: readonly PlannedCall[],
        prompt: string,
        context: ProjectContext = fourFour
    ) {
        const result = ground([call(chord), ...calls], prompt, context);

        return {
            chordAdded: result.actions.some((action) => action.type === 'addChordEvent'),
            reasons: result.rejections.map((rejection) => rejection.reason),
        };
    }

    const refused = { chordAdded: false };

    describe('R17-1 refuses a chord clause that holds a mark no reader consumes', () => {
        it.each([
            { prompt: 'Add a chord in F # minor at beat 4', chord: { beat: 4, root: 5, quality: 'minor' } },
            { prompt: 'Add a chord in F # minor at beat 4', chord: { beat: 4, root: 6, quality: 'minor' } },
            { prompt: 'Add a chord in F ＃ minor at beat 4', chord: { beat: 4, root: 5, quality: 'minor' } },
            { prompt: 'Add a C major chord at beat 4 *', chord: { beat: 4, root: 0, quality: 'major' } },
            { prompt: 'Add a C major chord @ beat 4', chord: { beat: 4, root: 0, quality: 'major' } },
            { prompt: 'Add a C/E major chord at beat 4', chord: { beat: 4, root: 0, quality: 'major' } },
        ])('refuses: $prompt with root $chord.root', ({ prompt, chord }) => {
            expect(observeChord(chord, [], prompt)).toMatchObject(refused);
        });
    });

    it('R17-2 refuses a chord when a mark follows the mute target in an outside segment', () => {
        expect(
            observeChord(
                { beat: 0, root: 0, quality: 'major' },
                [muteDrums],
                'Add a C major chord at beat 0 and mute Drums #',
                drums
            )
        ).toMatchObject(refused);
    });

    it('R17-3 refuses a quality that is not next to the root: "on the ninth"', () => {
        expect(
            observeChord({ beat: 4, root: 0, quality: '9' }, [], 'Add a C chord at beat 4 on the ninth')
        ).toMatchObject(refused);
    });

    it('R17-4 refuses a quality phrase whose parts a comma separates', () => {
        expect(observeChord({ beat: 4, root: 0, quality: 'min7' }, [], 'Add a C min, 7 chord at beat 4')).toMatchObject(
            refused
        );
    });

    it('R17-5 refuses a position whose word and figure a root or quality separates', () => {
        expect(observeChord({ beat: 4, root: 0, quality: 'major' }, [], 'Add a chord at beat C major 4')).toMatchObject(
            refused
        );
    });

    it('R17-6 refuses a spaced slash in the meter a command states beside the chord', () => {
        expect(
            observeChord(
                { beat: 4, root: 0, quality: 'major' },
                [{ name: 'addTimeSignatureChange', arguments: { beat: 8, numerator: 3, denominator: 4 } }],
                'Add a C major chord at beat 4 and set the time signature to 3 / 4'
            )
        ).toMatchObject(refused);
    });

    it('R17-7 refuses a slash inside the chord clause: Add a C major chord at bar 3/4', () => {
        expect(
            observeChord({ beat: 8, root: 0, quality: 'major' }, [], 'Add a C major chord at bar 3/4')
        ).toMatchObject(refused);
    });

    describe('controls keep the outcome they had before round 17', () => {
        it.each([
            { prompt: 'Add an F# minor chord at beat 4', chord: { beat: 4, root: 6, quality: 'minor' } },
            { prompt: 'Add an F♯ minor chord at beat 4', chord: { beat: 4, root: 6, quality: 'minor' } },
            { prompt: 'Add a Gb major chord at beat 4', chord: { beat: 4, root: 6, quality: 'major' } },
            { prompt: 'Could you add a C major chord at beat 4?', chord: { beat: 4, root: 0, quality: 'major' } },
            { prompt: 'Add a C major chord at beat 4, please.', chord: { beat: 4, root: 0, quality: 'major' } },
            { prompt: 'Add a C minor seventh chord at bar 2', chord: { beat: 4, root: 0, quality: 'min7' } },
        ])('grounds: $prompt', ({ prompt, chord }) => {
            expect(observeChord(chord, [], prompt)).toEqual({ chordAdded: true, reasons: [] });
        });

        it('refuses a shorthand: Add a Cm7 chord at bar 2', () => {
            expect(observeChord({ beat: 4, root: 0, quality: 'min7' }, [], 'Add a Cm7 chord at bar 2')).toMatchObject(
                refused
            );
        });

        it('grounds the chord beside a tempo whose figure carries a percent sign', () => {
            expect(
                observeChord(
                    { beat: 4, root: 0, quality: 'major' },
                    [{ name: 'setTempo', arguments: { bpm: 50 } }],
                    'Add a C major chord at beat 4 and set tempo to 50%'
                )
            ).toMatchObject({ chordAdded: true });
        });
    });
});

describe('round 18: a guillemet and a percent sign in a chord clause are unread marks', () => {
    const cMajorAtFour = { beat: 4, root: 0, quality: 'major' };

    it.each(['Add a chord «C major» at beat 4', 'Add a C major chord at beat 4 %'])(
        'refuses the chord: %s',
        (prompt) => {
            const result = ground([call(cMajorAtFour)], prompt);

            expect(result.actions).toEqual([]);
            expect(result.rejections).toHaveLength(1);
        }
    );
});

describe('round 19: the opening of an owned command is cut at its raw offset, not its normalized one', () => {
    const named = (id: string, name: string) => ({ ...lead, id: `track-${id}`, name });
    const contextOf = (...names: string[]): ProjectContext => ({
        ...fourFour,
        tracks: names.map((name) => named(name.toLowerCase(), name)),
    });
    const cAtZero = { beat: 0, root: 0, quality: 'major' };
    const muteDrums = { name: 'muteTrack', arguments: { trackId: 'track-drums', muted: true } };

    /** Whether the chord call grounded beside the mute, and every reason grounding gave for refusing. */
    function observeChord(prompt: string, context: ProjectContext) {
        const result = ground([call(cAtZero), muteDrums], prompt, context);

        return {
            chordAdded: result.actions.some((action) => action.type === 'addChordEvent'),
            reasons: result.rejections.map((rejection) => rejection.reason),
        };
    }

    it.each([
        {
            label: 'R19-1 one masked name',
            prompt: 'Add a C major chord at beat 0 and G mute track Drums',
            names: ['G', 'Drums'],
        },
        {
            label: 'R19-2 two masked names',
            prompt: 'Add a C major chord at beat 0 and G Dm mute track Drums',
            names: ['G', 'Dm', 'Drums'],
        },
    ])('$label before the verb refuses the chord with the census reason', ({ prompt, names }) => {
        expect(observeChord(prompt, contextOf(...names))).toMatchObject({
            chordAdded: false,
            reasons: expect.arrayContaining([OUTSIDE]),
        });
    });

    it('R19-3 control: a comma and two spaces before the verb keep the chord, since "please" is courtesy', () => {
        expect(
            observeChord('Add a C major chord at beat 0 and please,  mute track Drums', contextOf('Lead', 'Drums'))
        ).toMatchObject({ chordAdded: true });
    });
});

describe('round 20: a word that joins the chord to another command must be a neutral joiner', () => {
    const drums: ProjectContext = { ...fourFour, tracks: [{ ...lead, id: 'track-drums', name: 'Drums' }] };
    const cAtZero = { beat: 0, root: 0, quality: 'major' };
    const muteDrums = { name: 'muteTrack', arguments: { trackId: 'track-drums', muted: true } };

    /** Whether the chord call grounded beside the mute, and every reason grounding gave for refusing. */
    function observeChord(prompt: string) {
        const result = ground([muteDrums, call(cAtZero)], prompt, drums);

        return {
            chordAdded: result.actions.some((action) => action.type === 'addChordEvent'),
            reasons: result.rejections.map((rejection) => rejection.reason),
        };
    }

    it.each([
        'Mute Drums, or add a C major chord at bar 1',
        'Mute Drums, unless you add a C major chord at bar 1',
        'Mute Drums, instead of add a C major chord at bar 1',
        'Mute Drums, except add a C major chord at bar 1',
        'Mute Drums, but add a C major chord at bar 1',
        'Mute Drums, so add a C major chord at bar 1',
        'Mute Drums / add a C major chord at bar 1',
    ])('R20-1 refuses the chord with the census reason: %s', (prompt) => {
        expect(observeChord(prompt)).toMatchObject({
            chordAdded: false,
            reasons: expect.arrayContaining([OUTSIDE]),
        });
    });

    it.each([
        'Mute Drums and add a C major chord at bar 1',
        'Mute Drums, then add a C major chord at bar 1',
        'Mute Drums; add a C major chord at bar 1',
        'Mute Drums - add a C major chord at bar 1',
        'Mute Drums & add a C major chord at bar 1',
    ])('controls keep the chord beside a neutral joiner: %s', (prompt) => {
        expect(observeChord(prompt)).toMatchObject({ chordAdded: true });
    });
});

describe('round 21: a quotation after a naming word is a label only for a command that takes a name', () => {
    const drums: ProjectContext = { ...fourFour, tracks: [{ ...lead, id: 'track-drums', name: 'Drums' }] };
    const cAtZero = { beat: 0, root: 0, quality: 'major' };
    const setTempo = { name: 'setTempo', arguments: { bpm: 100 } };
    const muteDrums = { name: 'muteTrack', arguments: { trackId: 'track-drums', muted: true } };

    /** Whether the chord call grounded beside the calls, and every reason grounding gave for refusing. */
    function observeChord(calls: readonly PlannedCall[], prompt: string, context: ProjectContext) {
        const result = ground([call(cAtZero), ...calls], prompt, context);

        return {
            chordAdded: result.actions.some((action) => action.type === 'addChordEvent'),
            reasons: result.rejections.map((rejection) => rejection.reason),
        };
    }

    const refusedAsOutside = { chordAdded: false, reasons: expect.arrayContaining([OUTSIDE]) };

    it.each([
        'Add a C major chord at beat 0 and set the tempo to 100 titled "also add an F major chord at beat 4"',
        'Add a C major chord at beat 0 and set the tempo to 100 called "also add an F major chord at beat 4"',
        'Add a C major chord at beat 0 and set tempo to 100 titled "also add an F major chord at beat 4"',
        'Add a C major chord at beat 0 and set tempo to 100 called "also add an F major chord at beat 4"',
    ])('R21-1 refuses a chord when a tempo carries a quotation that hides a chord: %s', (prompt) => {
        expect(observeChord([setTempo], prompt, fourFour)).toMatchObject(refusedAsOutside);
    });

    it('R21-3 refuses a chord when a mute is named with a quotation that hides a chord', () => {
        expect(
            observeChord(
                [muteDrums],
                'Add a C major chord at beat 0 and mute track Drums named "add F major at beat 4"',
                drums
            )
        ).toMatchObject(refusedAsOutside);
    });
});

describe('round 22: another command beside a chord holds no free-text quotation and no naming phrase', () => {
    const cAtZero = { beat: 0, root: 0, quality: 'major' };

    it('R22-4 control: a quotation of a project name alone in a name slot stays owned', () => {
        const result = ground(
            [call(cAtZero), { name: 'muteTrack', arguments: { trackId: 'track-drums', muted: true } }],
            'Add a C major chord at beat 0 and mute track "Drums"',
            { ...fourFour, tracks: [{ ...lead, id: 'track-drums', name: 'Drums' }] }
        );

        expect({
            added: result.actions.map((action) => action.type),
            reasons: result.rejections.map((rejection) => rejection.reason),
        }).toEqual({ added: expect.arrayContaining(['addChordEvent', 'muteTrack']), reasons: [] });
    });

    function observeChord(calls: readonly PlannedCall[], prompt: string) {
        const result = ground([call(cAtZero), ...calls], prompt, fourFour);

        return {
            chordAdded: result.actions.some((action) => action.type === 'addChordEvent'),
            reasons: result.rejections.map((rejection) => rejection.reason),
        };
    }

    const refusedAsOutside = { chordAdded: false, reasons: expect.arrayContaining([OUTSIDE]) };

    it('R22-1 refuses a chord when a track is titled with a quotation that hides a chord', () => {
        expect(
            observeChord(
                [{ name: 'addTrack', arguments: { kind: 'midi' } }],
                'Add a C major chord at beat 0 and add a midi track titled "also add an F major chord at beat 4"'
            )
        ).toMatchObject(refusedAsOutside);
    });

    it('R22-2 refuses a chord when a second quotation follows the marker name', () => {
        expect(
            observeChord(
                [{ name: 'addMarker', arguments: { beat: 8, name: 'A' } }],
                'Add a C major chord at beat 0 and add a marker named "A" at beat 8 called "add an F major chord at beat 4"'
            )
        ).toMatchObject(refusedAsOutside);
    });

    it('R22-3 refuses a chord when a tempo is named with a chord shorthand', () => {
        expect(
            observeChord(
                [{ name: 'setTempo', arguments: { bpm: 100 } }],
                'Add a C major chord at beat 0 and set tempo to 100 named Am7'
            )
        ).toMatchObject(refusedAsOutside);
    });
});

describe('round 24: a quote inside a project name pairs differently once the name is masked', () => {
    const named = (id: string, name: string) => ({ ...lead, id: `track-${id}`, name });
    const cAtFour = { beat: 4, root: 0, quality: 'major' };

    function observeChord(prompt: string, name: string) {
        const result = ground([call(cAtFour)], prompt, { ...fourFour, tracks: [named('named', name)] });

        return {
            chordAdded: result.actions.some((action) => action.type === 'addChordEvent'),
            reasons: result.rejections.map((rejection) => rejection.reason),
        };
    }

    const refusedAsOutside = { chordAdded: false, reasons: expect.arrayContaining([OUTSIDE]) };

    it('R24-1 refuses a chord whose quotation opens inside a project name', () => {
        expect(observeChord('Add a C major chord at beat 4 ‘80s Pads F major at beat 8’', '‘80s Pads')).toMatchObject(
            refusedAsOutside
        );
    });

    it('R24-3 refuses a chord whose quotation only pairs once the name holding an apostrophe is masked', () => {
        // Raw pairing closes the quote at the name's apostrophe, before the chord; masked pairing runs to the end.
        expect(observeChord("please 'please it's add a C major chord at beat 4 please'", "it's")).toMatchObject(
            refusedAsOutside
        );
    });

    it('R24-2 refuses a chord whose quotation opens beside a project name holding an apostrophe', () => {
        expect(
            observeChord("Add a C major chord at beat 4 'Guns N' Roses F major at beat 8'", "Guns N' Roses")
        ).toMatchObject(refusedAsOutside);
    });
});

describe('a name that reads as a chord is only a name to another command', () => {
    const contextWith = (...names: string[]): ProjectContext => ({
        ...fourFour,
        tracks: [lead, ...names.map((name) => ({ ...lead, id: `track-${name.toLowerCase()}`, name }))],
    });

    const rename = (trackId: string, name: string): PlannedCall => ({
        name: 'renameTrack',
        arguments: { trackId, name },
    });
    const addReverb = (trackId: string): PlannedCall => ({
        name: 'addDevice',
        arguments: { trackId, deviceType: 'builtin-reverb' },
    });
    const withReverb = (context: ProjectContext): ProjectContext => ({
        ...context,
        availableDeviceTypes: [{ id: 'builtin-reverb', name: 'Reverb' }],
    });
    const mute = (trackId: string): PlannedCall => ({ name: 'muteTrack', arguments: { trackId, muted: true } });
    const trackGain = (args: Record<string, number>): PlannedCall => ({
        name: 'setTrackGain',
        arguments: { trackId: 'track-chords', ...args },
    });

    it.each([
        { prompt: 'Rename track Bass to Am', calls: [rename('track-bass', 'Am')], context: contextWith('Bass') },
        {
            prompt: 'Rename track Bass to Chords',
            calls: [rename('track-bass', 'Chords')],
            context: contextWith('Bass'),
        },
        { prompt: 'Rename track Am to Lead', calls: [rename('track-am', 'Lead')], context: contextWith('Am') },
        {
            prompt: 'Add reverb to Chords',
            calls: [addReverb('track-chords')],
            context: withReverb(contextWith('Chords')),
        },
        {
            prompt: 'Set the Chords volume to -6 dB',
            calls: [trackGain({ gainDb: -6 })],
            context: contextWith('Chords'),
        },
        { prompt: 'Turn Chords down by 3 dB', calls: [trackGain({ deltaDb: -3 })], context: contextWith('Chords') },
        { prompt: 'Make Chords louder by 3 dB', calls: [trackGain({ deltaDb: 3 })], context: contextWith('Chords') },
        { prompt: 'Add reverb to Am', calls: [addReverb('track-am')], context: withReverb(contextWith('Am')) },
        { prompt: 'Mute Am', calls: [mute('track-am')], context: contextWith('Am') },
    ])('grounds "$prompt" with no rejection', ({ prompt, calls, context }) => {
        expect(ground(calls, prompt, context).rejections).toEqual([]);
    });

    const emptyTrack = (id: string, name: string): ProjectContextTrack => ({
        ...lead,
        id,
        name,
        clipCount: 0,
        clips: [],
    });
    const band: ProjectContext = {
        ...fourFour,
        tracks: [lead, emptyTrack('track-drums', 'Drums'), emptyTrack('track-bass', 'Bass')],
    };
    const addTrack = (name: string): PlannedCall => ({ name: 'addTrack', arguments: { name, kind: 'midi' } });
    const createBus = (name: string): PlannedCall => ({ name: 'createBus', arguments: { name } });
    const muteDrums: PlannedCall = { name: 'muteTrack', arguments: { trackId: 'track-drums', muted: true } };

    function reasonsFor(calls: readonly PlannedCall[], prompt: string, context = band) {
        return ground(calls, prompt, context).rejections.map((rejection) => rejection.reason);
    }

    it.each([
        { prompt: 'Create a Chords MIDI track', calls: [addTrack('Chords')] },
        { prompt: 'Create a Chord Pad MIDI track', calls: [addTrack('Chord Pad')] },
        { prompt: 'Create a Chord Stabs MIDI track', calls: [addTrack('Chord Stabs')] },
        { prompt: 'Create a Chord Pad bus', calls: [createBus('Chord Pad')] },
        { prompt: 'Create a Chord Stabs bus', calls: [createBus('Chord Stabs')] },
        { prompt: 'Add a Chords bus', calls: [createBus('Chords')] },
        { prompt: 'Add a C chord bus', calls: [createBus('C chord')] },
        { prompt: 'Create a Am MIDI track', calls: [addTrack('Am')] },
        { prompt: 'Create a Dm7 MIDI track', calls: [addTrack('Dm7')] },
        { prompt: 'Add a Am bus', calls: [createBus('Am')] },
        { prompt: 'Add a Dm7 bus', calls: [createBus('Dm7')] },
        { prompt: 'Create a Am bus', calls: [createBus('Am')] },
        { prompt: 'Create a Dm7 bus', calls: [createBus('Dm7')] },
    ])('grounds the creation of a chord-like name: "$prompt"', ({ prompt, calls }) => {
        expect(reasonsFor(calls, prompt)).toEqual([]);
    });

    it.each([
        { prompt: 'Mute Drums and add a Chords bus' },
        { prompt: 'Mute Drums then add a Chords bus' },
        { prompt: 'Mute Drums, add a Chords bus' },
        { prompt: 'Mute Drums. Add a Chords bus' },
    ])('grounds two commands, one creating a Chords bus: "$prompt"', ({ prompt }) => {
        expect(reasonsFor([muteDrums, createBus('Chords')], prompt)).toEqual([]);
    });

    it.each([
        {
            prompt: 'Rename Bass to Add Chords',
            calls: [{ name: 'renameTrack', arguments: { trackId: 'track-bass', name: 'Add Chords' } }],
        },
        {
            prompt: 'Rename clip Song to Add Chords',
            calls: [{ name: 'renameClip', arguments: { clipId: 'clip-song', name: 'Add Chords' } }],
        },
    ])('grounds a rename to a name that asks for chords: "$prompt"', ({ prompt, calls }) => {
        expect(reasonsFor(calls, prompt)).toEqual([]);
    });
});

describe('a chord stated in bars is refused beside a meter change, which moves the bars', () => {
    const MOVED_BARS =
        'This request changes the meter, which moves the bars; state the chord in beats or change the meter in its own request';
    const meter: PlannedCall = { name: 'setTimeSignature', arguments: { numerator: 3, denominator: 4 } };
    const meterAtBarNine: PlannedCall = {
        name: 'addTimeSignatureChange',
        arguments: { range: { startBar: 9, endBar: 9 }, numerator: 3, denominator: 4 },
    };
    const cAt = (beat: number) => call({ beat, root: 0, quality: 'major' });
    const listed = [
        call({ beat: 0, root: 0, quality: 'major' }),
        call({ beat: 4, root: 5, quality: 'major' }),
        call({ beat: 8, root: 7, quality: 'major' }),
    ];

    it.each([
        { prompt: 'Set the time signature to 3/4 and add a C major chord at bar 3', calls: [meter, cAt(8)] },
        { prompt: 'Set the time signature to 3/4 and add a C major chord at bar 3', calls: [meter, cAt(6)] },
        { prompt: 'Add a C major chord at bar 3 and set the time signature to 3/4', calls: [cAt(8), meter] },
        {
            prompt: 'Add a C major chord at beat 4 lasting 1 bar and set the time signature to 3/4',
            calls: [call({ beat: 4, root: 0, quality: 'major', duration: 4 }), meter],
        },
        {
            prompt: 'Set the time signature to 3/4. Add C, F and G chords at bars 1, 2 and 3.',
            calls: [meter, ...listed],
        },
        {
            prompt: 'Add a time signature change to 3/4 at bar 9 and add a C major chord at bar 3',
            calls: [meterAtBarNine, cAt(8)],
        },
        {
            prompt: 'Remove the time signature change at bar 9 and add a C major chord at bar 3',
            calls: [{ name: 'removeTimeSignatureChange', arguments: { range: { startBar: 9, endBar: 9 } } }, cAt(8)],
        },
        {
            prompt: 'Set the time signature to 3/4. Add chords C major at bar 1 and F minor at bar 3.',
            calls: [meter, cAt(0), call({ beat: 8, root: 5, quality: 'minor' })],
        },
    ])('refuses "$prompt"', ({ prompt, calls }) => {
        const result = ground(calls, prompt);
        const chordReasons = result.rejections
            .filter((rejection) => rejection.name === 'addChordEvent')
            .map((rejection) => rejection.reason);

        expect(chordReasons).toEqual(calls.filter(({ name }) => name === 'addChordEvent').map(() => MOVED_BARS));
        expect(result.actions.filter((action) => action.type === 'addChordEvent')).toEqual([]);
    });

    it('grounds a chord stated in beats beside a meter change', () => {
        const result = ground([meter, cAt(8)], 'Set the time signature to 3/4 and add a C major chord at beat 8');

        expect(result.rejections).toEqual([]);
        expect(result.actions.filter((action) => action.type === 'addChordEvent')).toEqual([
            { type: 'addChordEvent', payload: { beat: 8, root: 0, quality: 'major' } },
        ]);
    });

    it('grounds a chord list stated in beats beside a meter change', () => {
        const result = ground(
            [meter, ...listed],
            'Set the time signature to 3/4. Add C, F and G chords at beats 0, 4 and 8.'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions.filter((action) => action.type === 'addChordEvent')).toEqual([
            { type: 'addChordEvent', payload: { beat: 0, root: 0, quality: 'major' } },
            { type: 'addChordEvent', payload: { beat: 4, root: 5, quality: 'major' } },
            { type: 'addChordEvent', payload: { beat: 8, root: 7, quality: 'major' } },
        ]);
    });

    it('grounds a chord at bar 1 beside a meter change because bar 1 starts at beat 0 in every meter', () => {
        const result = ground([cAt(0), meter], 'Add a C major chord at bar 1 and set the time signature to 3/4');

        expect(result.rejections).toEqual([]);
        expect(result.actions.filter((action) => action.type === 'addChordEvent')).toEqual([
            { type: 'addChordEvent', payload: { beat: 0, root: 0, quality: 'major' } },
        ]);
    });

    it('grounds a chord at bar 1 for 2 beats beside a meter change', () => {
        const result = ground(
            [call({ beat: 0, root: 0, quality: 'major', duration: 2 }), meter],
            'Add a C major chord at bar 1 for 2 beats and set the time signature to 3/4'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions.filter((action) => action.type === 'addChordEvent')).toEqual([
            { type: 'addChordEvent', payload: { beat: 0, root: 0, quality: 'major', duration: 2 } },
        ]);
    });

    it.each([
        {
            prompt: 'Add a C major chord at bar 1 lasting 1 bar and set the time signature to 3/4',
            calls: [call({ beat: 0, root: 0, quality: 'major', duration: 4 }), meter],
        },
        {
            prompt: 'Add a C major chord at bar 1 beat 2 and set the time signature to 3/4',
            calls: [cAt(1), meter],
        },
        {
            prompt: 'Add a C major chord at bar 1.5 and set the time signature to 3/4',
            calls: [cAt(2), meter],
        },
        {
            prompt: 'Add a C major chord at bar 10 and set the time signature to 3/4',
            calls: [cAt(36), meter],
        },
    ])('still refuses bar-dependent chord "$prompt" beside a meter change', ({ prompt, calls }) => {
        const result = ground(calls, prompt);
        const chordReasons = result.rejections
            .filter((rejection) => rejection.name === 'addChordEvent')
            .map((rejection) => rejection.reason);

        expect(chordReasons).toEqual([MOVED_BARS]);
        expect(result.actions.filter((action) => action.type === 'addChordEvent')).toEqual([]);
    });

    // The meter call is refused by the time-phrase guard, so only the chord call's own outcome is observed.
    it('refuses no chord stated in beats for a bar the meter command names', () => {
        const result = ground(
            [meterAtBarNine, cAt(8)],
            'Add a time signature change to 3/4 at bar 9 and add a C major chord at beat 8'
        );

        expect(result.rejections.filter((rejection) => rejection.name === 'addChordEvent')).toEqual([]);
    });
});

describe('natural chord reader forms and fail-closed guards (#8665, #8571)', () => {
    const namedTrack = (id: string, name: string): ProjectContextTrack => ({
        ...lead,
        id: `track-${id}`,
        name,
        clipCount: 0,
        clips: [],
    });
    const mixContext: ProjectContext = {
        ...fourFour,
        tracks: [lead, namedTrack('drums', 'Drums'), namedTrack('bass', 'Bass'), namedTrack('vocals', 'Vocals')],
    };
    const rootContext = (...names: string[]): ProjectContext => ({
        ...mixContext,
        tracks: [...mixContext.tracks, ...names.map((name) => namedTrack(name.toLowerCase(), name))],
    });

    const cAt = (beat: number, root = 0, quality = 'major') => call({ beat, root, quality });
    const tempo90: PlannedCall = { name: 'setTempo', arguments: { bpm: 90 } };
    const vocals60: PlannedCall = { name: 'setTrackGain', arguments: { trackId: 'track-vocals', gain: 0.6 } };
    const drums60: PlannedCall = { name: 'setTrackGain', arguments: { trackId: 'track-drums', gain: 0.6 } };
    const muteDrums: PlannedCall = { name: 'muteTrack', arguments: { trackId: 'track-drums', muted: true } };
    const muteBass: PlannedCall = { name: 'muteTrack', arguments: { trackId: 'track-bass', muted: true } };

    describe('Form A: verbs, optional article or "one", and elided continuation', () => {
        it.each([
            { prompt: 'Add G major chord at beat 4', calls: [cAt(4, 7, 'major')] },
            { prompt: 'Add one C major chord at beat 4', calls: [cAt(4, 0, 'major')] },
            { prompt: 'Put G major chord at beat 4', calls: [cAt(4, 7, 'major')] },
            { prompt: 'Write G major chord at beat 4', calls: [cAt(4, 7, 'major')] },
            { prompt: 'Put one C major chord at beat 4', calls: [cAt(4, 0, 'major')] },
            {
                prompt: 'Add a C major chord at beat 4 and F minor chord at beat 8',
                calls: [cAt(4, 0, 'major'), cAt(8, 5, 'minor')],
            },
        ])('grounds "$prompt"', ({ prompt, calls }) => {
            const result = ground(calls, prompt, mixContext);

            expect(result.rejections).toEqual([]);
            expect(result.actions.map((action) => action.type)).toEqual(calls.map((c) => c.name));
        });

        it('refuses a chord call on "Rename Bass to C major chord" because no chord verb precedes the phrase', () => {
            const result = ground([cAt(0)], 'Rename Bass to C major chord', mixContext);

            expect(result.actions.map((action) => action.type)).not.toContain('addChordEvent');
            expect(result.rejections.length).toBeGreaterThan(0);
        });

        it.each([
            {
                prompt: 'Add one C major chord at beat 4 one',
                calls: [cAt(4, 0, 'major')],
                context: mixContext,
            },
            {
                prompt: 'Add a C major chord at beat 4 write',
                calls: [cAt(4, 0, 'major')],
                context: mixContext,
            },
            {
                prompt: 'Add a C major chord at beat 4 put',
                calls: [cAt(4, 0, 'major')],
                context: mixContext,
            },
        ])('refuses "$prompt"', ({ prompt, calls, context }) => {
            const result = ground(calls, prompt, context);

            expect(result.rejections.length).toBeGreaterThan(0);
        });
    });

    describe('Form B: set the tempo beside a chord', () => {
        it.each([
            { prompt: 'Set the tempo to 90. Add a C major chord at beat 4', calls: [tempo90, cAt(4)] },
            { prompt: 'Set the tempo to 90 and add a C major chord at beat 4', calls: [tempo90, cAt(4)] },
            { prompt: 'Add a C major chord at beat 4 and set the tempo to 90', calls: [cAt(4), tempo90] },
        ])('grounds "$prompt"', ({ prompt, calls }) => {
            const result = ground(calls, prompt, mixContext);

            expect(result.rejections).toEqual([]);
            expect(result.actions.map((action) => action.type)).toEqual(calls.map((c) => c.name));
        });
    });

    describe('Form C: chord track target phrase', () => {
        it.each([
            { prompt: 'Add a C major chord to the chord track at beat 4', calls: [cAt(4)] },
            { prompt: 'Add a C major chord on the chord track at bar 2', calls: [cAt(4)] },
            { prompt: 'Add a C major chord at beat 4 to the chord track', calls: [cAt(4)] },
        ])('grounds "$prompt"', ({ prompt, calls }) => {
            const result = ground(calls, prompt, mixContext);

            expect(result.rejections).toEqual([]);
            expect(result.actions.map((action) => action.type)).toEqual(['addChordEvent']);
        });

        it.each([
            { prompt: 'Add a C major chord on the Bass track at beat 4', calls: [cAt(4)] },
            { prompt: 'Add a C major chord on the chord track beat 4', calls: [cAt(4)] },
            { prompt: 'Add a C major chord to the chord track', calls: [cAt(0)] },
            { prompt: 'Add a C major chord at beat 4 to the chord track to the chord track', calls: [cAt(4)] },
        ])('refuses "$prompt"', ({ prompt, calls }) => {
            const result = ground(calls, prompt, mixContext);

            expect(result.actions.map((action) => action.type)).not.toContain('addChordEvent');
            expect(result.rejections.some((rejection) => rejection.name === 'addChordEvent')).toBe(true);
        });
    });

    describe('Form D: referenced percent level clauses beside chords', () => {
        it.each([
            { prompt: 'add a C major chord at beat 4 and set Vocals volume to 60%', calls: [cAt(4), vocals60] },
            { prompt: 'set Vocals volume to 60% and add a C major chord at beat 4', calls: [vocals60, cAt(4)] },
            {
                prompt: 'add a C major chord at beat 4 and a G major chord at beat 8 and set Vocals volume to 60%',
                calls: [cAt(4), cAt(8, 7, 'major'), vocals60],
            },
            {
                prompt: 'set Vocals volume to 60%, add a C major chord at beat 4 and set Drums volume to 60%',
                calls: [vocals60, cAt(4), drums60],
            },
            {
                prompt: 'add a C major chord at beat 4 and set Vocals volume to 60% and mute Bass',
                calls: [cAt(4), vocals60, muteBass],
            },
        ])('grounds "$prompt"', ({ prompt, calls }) => {
            const result = ground(calls, prompt, mixContext);

            expect(result.rejections).toEqual([]);
            expect(result.actions.map((action) => action.type)).toEqual(calls.map((c) => c.name));
        });

        it.each([
            {
                prompt: 'add a C major chord at beat 4 and set Vocals volume to 60% G',
                calls: [cAt(4), vocals60],
                context: mixContext,
            },
            {
                prompt: 'add a C major chord at beat 4 and set Vocals D volume to 60%',
                calls: [cAt(4), vocals60],
                context: rootContext('D'),
            },
            {
                prompt: 'add a C major chord at beat 4 and set Vocals volume to 60',
                calls: [cAt(4), vocals60],
                context: mixContext,
            },
        ])('refuses "$prompt"', ({ prompt, calls, context }) => {
            const result = ground(calls, prompt, context);

            expect(result.actions.map((action) => action.type)).not.toContain('addChordEvent');
            expect(result.rejections.some((rejection) => rejection.name === 'addChordEvent')).toBe(true);
        });
    });

    describe('Form 1 negatives: quality-first stays strict', () => {
        it.each([
            { prompt: 'Add a minor chord on D major at bar 2', calls: [cAt(4, 2, 'minor')] },
            { prompt: 'Add a C minor chord on D at bar 2', calls: [cAt(4, 2, 'minor')] },
            { prompt: 'Add a minor chord on D beat 2', calls: [cAt(2, 2, 'minor')] },
        ])('refuses "$prompt"', ({ prompt, calls }) => {
            const result = ground(calls, prompt, mixContext);

            expect(result.actions.map((action) => action.type)).not.toContain('addChordEvent');
        });
    });

    describe('Form 2 negatives: consumed quoted rename target stays strict', () => {
        it.each([
            {
                prompt: 'Add a C major chord at bar 1 and rename track "Bass" to "Lead"',
                calls: [cAt(0), { name: 'renameTrack', arguments: { trackId: 'track-bass', name: 'Keys' } }],
                context: mixContext,
            },
            {
                prompt: 'Add a C major chord at bar 1 and rename track "Bass" to "Lead" "G"',
                calls: [cAt(0), { name: 'renameTrack', arguments: { trackId: 'track-bass', name: 'Lead' } }],
                context: rootContext('G'),
            },
            {
                prompt: 'Add a C major chord at bar 1 and rename track "Bass" to "Lead" G',
                calls: [cAt(0), { name: 'renameTrack', arguments: { trackId: 'track-bass', name: 'Lead' } }],
                context: rootContext('G'),
            },
        ])('refuses "$prompt"', ({ prompt, calls, context }) => {
            const result = ground(calls, prompt, context);

            expect(result.actions.map((action) => action.type)).not.toContain('addChordEvent');
        });
    });

    describe('Form 3: referenced decibel delta beside a chord', () => {
        it.each([
            {
                prompt: 'Add a C major chord at beat 4 and Drums up 3 dB',
                calls: [cAt(4), { name: 'setTrackGain', arguments: { trackId: 'track-drums', deltaDb: 3 } }],
            },
            {
                prompt: 'Add a C major chord at beat 4 and Drums down 3 dB',
                calls: [cAt(4), { name: 'setTrackGain', arguments: { trackId: 'track-drums', deltaDb: -3 } }],
            },
            {
                prompt: 'Add a C major chord at beat 4 and please Drums up 3 dB',
                calls: [cAt(4), { name: 'setTrackGain', arguments: { trackId: 'track-drums', deltaDb: 3 } }],
            },
        ])(
            'grounds the chord in "$prompt" while setTrackGain stays refused per AiRuntime AGENTS.md',
            ({ prompt, calls }) => {
                const result = ground(calls, prompt, mixContext);

                expect(result.actions).toEqual([
                    { type: 'addChordEvent', payload: { beat: 4, root: 0, quality: 'major' } },
                ]);
                expect(result.rejections).toEqual([
                    { index: 1, name: 'setTrackGain', reason: 'Provider action is not grounded in the user request' },
                ]);
            }
        );

        it.each([
            'Add a C major chord at beat 4 and Drums up 3 dB G',
            'Add a C major chord at beat 4 and G Drums up 3 dB',
        ])('refuses the chord for a root-named track in "%s"', (prompt) => {
            const result = ground(
                [cAt(4), { name: 'setTrackGain', arguments: { trackId: 'track-drums', deltaDb: 3 } }],
                prompt,
                rootContext('G')
            );

            expect(result.actions.map((action) => action.type)).not.toContain('addChordEvent');
        });
    });

    describe('Form 4 negatives: "let\'s" stays guarded', () => {
        it.each([
            "Don't, let's add a C major chord at beat 4",
            "Let's not add a C major chord at beat 4",
            "Add a C major chord at beat 4. Let's.",
            "Add a C major chord at beat 4. Let's make it minor.",
        ])('refuses "%s"', (prompt) => {
            const result = ground([cAt(4)], prompt, mixContext);

            expect(result.actions.map((action) => action.type)).not.toContain('addChordEvent');
        });
    });

    describe('Form 5 negatives: negated unplanned command stays strict', () => {
        it.each([
            {
                prompt: "add a C major chord at bar 2, don't change the tempo",
                calls: [cAt(4), tempo90],
            },
            {
                prompt: "add a C major chord at bar 2, don't add an F major chord",
                calls: [cAt(4)],
            },
            {
                prompt: "add a C major chord at bar 2, don't change the chord",
                calls: [cAt(4)],
            },
            {
                prompt: "add a C major chord at bar 2, don't change it",
                calls: [cAt(4)],
            },
            {
                prompt: "add a C major chord at bar 2, don't change the tempo later",
                calls: [cAt(4)],
            },
        ])('refuses "$prompt"', ({ prompt, calls }) => {
            const result = ground(calls, prompt, mixContext);

            expect(result.actions.map((action) => action.type)).not.toContain('addChordEvent');
        });
    });

    describe('Form 6: hyphenated root and quality', () => {
        it.each([
            { prompt: 'Add a C-minor chord at beat 4', calls: [cAt(4, 0, 'minor')] },
            { prompt: 'Add a F#-minor seventh chord at beat 4', calls: [cAt(4, 6, 'min7')] },
        ])('grounds "$prompt"', ({ prompt, calls }) => {
            const result = ground(calls, prompt, mixContext);

            expect(result.rejections).toEqual([]);
            expect(result.actions.map((action) => action.type)).toEqual(['addChordEvent']);
        });

        it.each([
            { prompt: 'Add a C - minor chord at beat 4', calls: [cAt(4, 0, 'minor')] },
            { prompt: 'Add a C--minor chord at beat 4', calls: [cAt(4, 0, 'minor')] },
        ])('refuses "$prompt"', ({ prompt, calls }) => {
            const result = ground(calls, prompt, mixContext);

            expect(result.actions.map((action) => action.type)).not.toContain('addChordEvent');
        });
    });

    describe('Form 7: article before a masked name slot', () => {
        it('grounds "Add a C major chord at beat 0 and mute a Drums"', () => {
            const result = ground([cAt(0), muteDrums], 'Add a C major chord at beat 0 and mute a Drums', mixContext);

            expect(result.rejections).toEqual([]);
            expect(result.actions.map((action) => action.type)).toEqual(['addChordEvent', 'muteTrack']);
        });

        it.each([
            {
                prompt: 'Add a C major chord at beat 0 and mute a Drums A',
                context: rootContext('A'),
            },
            {
                prompt: 'Add a C major chord at beat 0 and mute a Drums A',
                context: mixContext,
            },
            {
                prompt: 'Add a C major chord at beat 0 and mute Drums a',
                context: mixContext,
            },
        ])('refuses "$prompt"', ({ prompt, context }) => {
            const result = ground([cAt(0), muteDrums], prompt, context);

            expect(result.actions.map((action) => action.type)).not.toContain('addChordEvent');
        });
    });

    describe('Form 8: chord list after another command', () => {
        const cfgBeats = [cAt(0, 0, 'major'), cAt(4, 5, 'major'), cAt(8, 7, 'major')];

        it.each([
            {
                prompt: 'Set the tempo to 90 and add C, F and G chords at beats 0, 4 and 8',
                calls: [tempo90, ...cfgBeats],
            },
            {
                prompt: 'Mute Drums, add C, F and G chords at bars 1, 2 and 3',
                calls: [muteDrums, ...cfgBeats],
            },
        ])('grounds "$prompt"', ({ prompt, calls }) => {
            const result = ground(calls, prompt, mixContext);

            expect(result.rejections).toEqual([]);
            expect(result.actions.map((action) => action.type)).toEqual(calls.map((c) => c.name));
        });

        it.each([
            'Mute Drums, or add C, F and G chords at bars 1, 2 and 3',
            'Mute Drums, really add C, F and G chords at bars 1, 2 and 3',
            "Mute Drums, don't add C, F and G chords at bars 1, 2 and 3",
        ])('refuses "%s"', (prompt) => {
            const result = ground([muteDrums, ...cfgBeats], prompt, mixContext);

            expect(result.actions.map((action) => action.type)).not.toContain('addChordEvent');
        });
    });

    describe('G3 digit-suffixed chords', () => {
        it.each([
            { prompt: 'Add C9 at bar 1', args: { beat: 0, root: 0, quality: '9' } },
            { prompt: 'Add A6 at bar 2', args: { beat: 4, root: 9, quality: '6' } },
            { prompt: 'Add F#7 at bar 2', args: { beat: 4, root: 6, quality: '7' } },
        ])('grounds "$prompt"', ({ prompt, args }) => {
            const result = ground([call(args)], prompt, mixContext);

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([{ type: 'addChordEvent', payload: args }]);
        });

        it.each([
            { prompt: 'Add G 7 at bar 2', args: { beat: 4, root: 7, quality: '7' } },
            { prompt: 'Add G4 at bar 2', args: { beat: 4, root: 7, quality: '4' } },
            { prompt: 'Add G7b9 at beat 8', args: { beat: 8, root: 7, quality: '7b9' } },
            { prompt: 'Add G76 at bar 2', args: { beat: 4, root: 7, quality: '7' } },
            { prompt: 'Add G7 major at bar 2', args: { beat: 4, root: 7, quality: '7' } },
            { prompt: 'Add G7 at bar 2', args: { beat: 4, root: 7, quality: 'major' } },
        ])('refuses "$prompt"', ({ prompt, args }) => {
            const result = ground([call(args)], prompt, mixContext);

            expect(result.actions.map((action) => action.type)).not.toContain('addChordEvent');
        });
    });
});

describe('a run of spaces inside a chord clause changes nothing', () => {
    it('grounds the chord across 2000 spaces', () => {
        const args = { beat: 4, root: 0, quality: 'major' };

        expect(observe([args], `Add a C major chord${' '.repeat(2000)}at beat 4`)).toMatchObject(admittedAs(args));
    });
});

describe('a track or bus named with "chord" grounds its own command', () => {
    const named: ProjectContext = {
        ...fourFour,
        tracks: [lead, { ...lead, id: 'track-chords', name: 'Chords', clipCount: 0, clips: [] }],
    };
    const createBus = (name: string): PlannedCall => ({ name: 'createBus', arguments: { name } });
    const addTrack = (name: string): PlannedCall => ({ name: 'addTrack', arguments: { name, kind: 'midi' } });
    const onChords = (name: string, args: Record<string, unknown> = {}): PlannedCall => ({
        name,
        arguments: { trackId: 'track-chords', ...args },
    });

    it.each([
        { prompt: 'Add a chord bus', planned: createBus('chord') },
        { prompt: 'Add chord bus', planned: createBus('chord') },
        { prompt: 'Add chord track', planned: addTrack('chord') },
        { prompt: 'Add chord pad track', planned: addTrack('chord pad') },
        { prompt: 'Add a Chord pad bus', planned: createBus('Chord pad') },
        { prompt: 'Mute Chords', planned: onChords('muteTrack', { muted: true }) },
        { prompt: 'Rename Chords to Keys', planned: onChords('renameTrack', { name: 'Keys' }) },
        { prompt: 'Delete Chords', planned: onChords('removeTrack') },
    ])('grounds "$prompt"', ({ prompt, planned }) => {
        const result = ground([planned], prompt, named);

        expect(result.rejections).toEqual([]);
        expect(result.actions.map((action) => action.type)).toEqual([planned.name]);
    });
});
