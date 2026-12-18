import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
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

function ground(calls: readonly ReturnType<typeof call>[], prompt: string, context = fourFour) {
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

function expectRefusedAt(argument: string, args: ChordArguments, prompt: string, context = fourFour) {
    const result = ground([call(args)], prompt, context);

    expect(result.actions).toEqual([]);
    expect(result.rejections.map((rejection) => rejection.reason)).toEqual([getValueMismatchReason(argument)]);
}

function expectAdmitted(args: ChordArguments, prompt: string, context = fourFour) {
    const result = ground([call(args)], prompt, context);

    expect(result.rejections).toEqual([]);
    expect(result.actions).toMatchObject([{ type: 'addChordEvent', payload: args }]);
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
                label: 'a root named only inside a quoted label',
                argument: 'root',
                args: { beat: 8, root: 0, quality: 'minor' },
                prompt: 'add a chord at beat 8, minor, on "Keys C"',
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
            expectRefusedAt(argument, args, prompt);
        });

        it('refuses a length in bars where the meter is not one over the chord', () => {
            setMeter(fourFour, [{ beat: 2, numerator: 3, denominator: 4 }]);

            expectRefusedAt(
                'duration',
                { beat: 4, root: 0, quality: 'major', duration: 8 },
                'add a chord at beat 4, C major, lasting 2 bars'
            );
        });

        it('refuses a length of a bar the call leaves out in a 3/4 project', () => {
            setMeter(threeFour, []);

            expectRefusedAt(
                'duration',
                { beat: 8, root: 0, quality: 'major' },
                'add a chord at beat 8, C major, for a bar',
                threeFour
            );
        });

        it('refuses a bar position when the transport meter and the context disagree', () => {
            setMeter(sixEight, []);

            expectRefusedAt('beat', { beat: 8, root: 7, quality: 'major' }, 'add a chord at bar 3, G major');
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
            expectAdmitted(args, prompt);
        });

        it('reads a length in bars in a 6/8 project with no meter change', () => {
            setMeter(sixEight, []);

            expectAdmitted(
                { beat: 4, root: 0, quality: 'major', duration: 6 },
                'add a chord at beat 4, C major, lasting 2 bars',
                sixEight
            );
        });

        it('converts a bar position through the meter map', () => {
            setMeter(fourFour, [{ beat: 4, numerator: 3, denominator: 4 }]);

            expectAdmitted({ beat: 7, root: 7, quality: 'major' }, 'add a chord at bar 3, G major');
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
        expectAdmitted(args, prompt);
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
        expectRefusedAt(argument, args, prompt);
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

    function expectEveryCallRefused(calls: readonly ChordArguments[], prompt: string, context = fourFour) {
        const result = ground(calls.map(call), prompt, context);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toHaveLength(calls.length);
    }

    it.each([
        { label: 'a negated add', calls: [cMajor], prompt: "Don't add a C major chord at beat 4" },
        {
            label: 'a negated insert at a bar',
            calls: [{ beat: 8, root: 5, quality: 'minor' }],
            prompt: 'Do not insert an F minor chord at bar 3',
        },
        { label: 'a negated list', calls: listCalls, prompt: 'Never add C, F and G chords at bars 1, 2 and 3' },
    ])('refuses $label', ({ calls, prompt }) => {
        expectEveryCallRefused(calls, prompt);
    });

    it.each([
        'Add a C major chord at beat 4 and remove an F minor chord at beat 8',
        'Add a C major chord at beat 4 and instead of an F minor chord at beat 8',
        'Add a C major chord at beat 4 and not an F minor chord at beat 8',
    ])('refuses a chord elided after another verb: %s', (prompt) => {
        expectEveryCallRefused([cMajor, fMinor], prompt);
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
        expectEveryCallRefused(calls, prompt);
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
        expectEveryCallRefused(calls, prompt);
    });

    it.each([
        { prompt: 'Add a C major chord at the end of bar 2', args: { ...cMajor } },
        { prompt: 'Add a C major chord after bar 2', args: { ...cMajor } },
        { prompt: 'Add a C major chord at beat 4 twice', args: { ...cMajor } },
        {
            prompt: 'Add an F minor chord at beat 4 and another F minor chord afterwards',
            args: { beat: 4, root: 5, quality: 'minor' },
        },
        { prompt: 'Add a C major chord at beat 4 for a whole note', args: { ...cMajor } },
        { prompt: 'Add a C major chord at beat 4 until the next chord', args: { ...cMajor } },
    ])('refuses words that carry no digit: $prompt', ({ args, prompt }) => {
        expectEveryCallRefused([args], prompt);
    });

    it('refuses a lone negated quality', () => {
        expectEveryCallRefused([{ beat: 4, root: 0, quality: 'minor' }], 'Add a C chord at beat 4, not minor');
    });

    it('does not read the article a and the word flat as a root', () => {
        expectEveryCallRefused([{ beat: 4, root: 8, quality: 'minor' }], 'Add a chord at beat 4, minor, a flat third');
    });

    it('still reads an A flat root', () => {
        expectAdmitted({ beat: 4, root: 8, quality: 'major' }, 'Add an A flat major chord at beat 4');
    });
});

describe('a chord request is admitted only when nothing else of the prompt speaks about chords', () => {
    const cMajor = { beat: 4, root: 0, quality: 'major' };
    const listCalls = [
        { beat: 0, root: 0, quality: 'major' },
        { beat: 4, root: 5, quality: 'major' },
        { beat: 8, root: 7, quality: 'major' },
    ];

    function expectEveryCallRefused(calls: readonly ChordArguments[], prompt: string) {
        const result = ground(calls.map(call), prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toHaveLength(calls.length);
    }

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
        expectEveryCallRefused(calls, prompt);
    });

    it.each([
        { prompt: 'Add a C major chord at beat 4. Make it minor.' },
        { prompt: 'Add a C major chord at beat 4. Make them longer.' },
    ])('refuses a later sentence that changes the chord: $prompt', ({ prompt }) => {
        expectEveryCallRefused([cMajor], prompt);
    });

    it.each([
        'No need to add a C major chord at beat 4',
        "You can't add a C major chord at beat 4",
        'Add a C major chord at beat 4. Never mind.',
    ])('refuses a request that withdraws or declines the chord: %s', (prompt) => {
        expectEveryCallRefused([cMajor], prompt);
    });

    it('refuses a length the clause does not state', () => {
        expectEveryCallRefused([{ beat: 8, root: 0, quality: 'major', duration: 4 }], 'add a chord at beat 8, C major');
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
        expectAdmitted(cMajor, 'Add a C major chord at beat 4. Then enable the metronome.');
    });

    it('refuses with the census reason a later sentence that opens no catalog command (turn the metronome on is no catalog phrase)', () => {
        expectRefusedWith(OUTSIDE, [cMajor], 'Add a C major chord at beat 4. Then turn the metronome on.');
    });

    it.each([
        'Add a C major chord at beat 4. Thanks!',
        'Add a C major chord at beat 4. Thank you.',
        'Add a C major chord at beat 4. Cheers',
        'Add a C major chord at beat 4. Sounds good.',
        'Add a C major chord at beat 4. Perfect, thanks!',
    ])('admits a closing courtesy after the chord: %s', (prompt) => {
        expectAdmitted(cMajor, prompt);
    });

    it.each([
        'Add a C major chord at beat 4. Actually 8.',
        'Add a C major chord at beat 4. Use bar 3 instead.',
        'Add a C major chord at beat 4. Keep it simple.',
        'Add a C major chord at beat 4. Thanks, but make it minor.',
    ])('refuses with the census reason text that is no closing courtesy: %s', (prompt) => {
        expectRefusedWith(OUTSIDE, [cMajor], prompt);
    });

    it('grounds the chord when a later sentence adds a marker', () => {
        expectAdmitted(cMajor, 'Add a C major chord at beat 4. Add a marker at bar 2.');
    });

    it.each(['B', 'A', 'B Synth', 'Minor Keys'])(
        'grounds the chord when another command in the sentence names a track called %s',
        (trackName) => {
            const context = { ...fourFour, tracks: [lead, { ...lead, id: 'track-named', name: trackName }] };

            expectAdmitted(cMajor, `Add a C major chord at beat 4 and mute track ${trackName}`, context);
        }
    );

    it('grounds the chord when the request says I need you to add it', () => {
        expectAdmitted(cMajor, 'I need you to add a C major chord at beat 4');
    });

    it('refuses the chord when the request says no need to add it', () => {
        expectEveryCallRefused([cMajor], 'No need to add a C major chord at beat 4');
    });

    it('refuses the chord when a clause of the same sentence says make it louder, since it is ambiguous', () => {
        expectRefusedWith(OUTSIDE, [cMajor], 'Add a C major chord at beat 4 and make it louder');
    });

    it('refuses the chord when a later sentence holds a quality word, even as ordinary speech', () => {
        expectRefusedWith(OUTSIDE, [cMajor], "Add a C major chord at beat 4. That's a major improvement.");
    });
});

const OUTSIDE = 'The request mentions a chord outside the part read for this call';
const WITHDRAWN = 'The request withdraws or negates the chord';
const LIST_UNPAIRED = 'The chord list does not pair exactly with the positions it names';

function expectRefusedWith(reason: string, calls: readonly ChordArguments[], prompt: string, context = fourFour) {
    const result = ground(calls.map(call), prompt, context);

    expect(result.actions).toEqual([]);
    expect(result.rejections.map((rejection) => rejection.reason)).toEqual(calls.map(() => reason));
}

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
        expectRefusedWith(OUTSIDE, [cMajor], prompt);
    });

    it.each([
        { name: 'R6 G7 at a beat', prompt: 'Add a C major chord at beat 0. G7 at beat 4.' },
        { name: 'R8 a bare G at a beat', prompt: 'Add a C major chord at beat 0. G at beat 4.' },
    ])('refuses by name a second chord written as shorthand: $name', ({ prompt }) => {
        expectRefusedWith(OUTSIDE, [cAtZero], prompt);
    });

    it('R7 refuses by name a shorthand chord after a list', () => {
        expectRefusedWith(OUTSIDE, listCalls, 'Add C, F and G chords at bars 1, 2 and 3. Dm at bar 4.');
    });

    it('refuses by name shorthand with no chord clause beside another command', () => {
        expectRefusedWith(
            OUTSIDE,
            [{ beat: 12, root: 2, quality: 'minor' }],
            'add Dm at bar 4 and set the Bass to -3 dB'
        );
    });

    it.each([
        'No need to add a C major chord at beat 4',
        "You can't add a C major chord at beat 4",
        'Add a C major chord at beat 4. Never mind.',
    ])('refuses by name a withdrawn chord: %s', (prompt) => {
        expectRefusedWith(WITHDRAWN, [cMajor], prompt);
    });

    it('refuses by name a negated list', () => {
        expectRefusedWith(WITHDRAWN, listCalls, 'Never add C, F and G chords at bars 1, 2 and 3');
    });

    it.each([
        'Add C, F and G chords at bars 1, 2 and 3, all minor',
        'Add C, F and G chords at bars 1, 2 and 3 over an E bass',
    ])('refuses by name a list that carries a qualifier: %s', (prompt) => {
        expectRefusedWith(LIST_UNPAIRED, listCalls, prompt);
    });

    it('A1 grounds a chord beside a marker named B', () => {
        expectAdmitted(cMajor, 'Add a C major chord at beat 4. Add marker B at bar 2.');
    });

    it('A2 grounds a list beside a command on the Drums track', () => {
        const context = { ...fourFour, tracks: [lead, drums] };
        const result = ground(
            listCalls.map(call),
            'Add C, F and G chords at bars 1, 2 and 3 and mute the Drums',
            context
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toHaveLength(3);
    });

    it('A3 grounds a list beside a marker command', () => {
        const result = ground(
            listCalls.map(call),
            'Add C, F and G chords at bars 1, 2 and 3 and add a marker at bar 4'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toHaveLength(3);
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

    function expectRefusedByName(calls: readonly ChordArguments[], prompt: string) {
        const result = ground(calls.map(call), prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toHaveLength(calls.length);
        for (const rejection of result.rejections) {
            expect(byName).toContain(rejection.reason);
        }
    }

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
        expectRefusedByName([cMajor], prompt);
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
        expectRefusedByName([cMajor], prompt);
    });

    it.each([
        { prompt: 'In bar 3, add a C major chord at beat 1', args: { beat: 1, root: 0, quality: 'major' } },
        { prompt: 'Starting at bar 3, add a C major chord at beat 2', args: { beat: 2, root: 0, quality: 'major' } },
        { prompt: 'For 2 bars, add a C major chord at beat 4', args: cMajor },
    ])('F3 refuses a figure that comes before the clause: $prompt', ({ prompt, args }) => {
        expectRefusedByName([args], prompt);
    });

    it.each([
        'Please add a C major chord at beat 4',
        'Could you please add a C major chord at beat 4',
        'I need you to add a C major chord at beat 4',
        'Now add a C major chord at beat 4, then',
    ])('keeps admitting a chord whose surrounding words are politeness: %s', (prompt) => {
        expectAdmitted(cMajor, prompt);
    });

    describe('F4 a request for chords that the plan does not add', () => {
        const drums = { ...lead, id: 'track-drums', name: 'Drums' };

        function groundBatch(
            toolCalls: readonly { name: string; arguments: Record<string, unknown> }[],
            prompt: string
        ) {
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

        it('rejects the whole batch when the chords are asked and only the mute is planned', () => {
            const result = groundBatch(
                [{ name: 'muteTrack', arguments: { trackId: 'track-drums', muted: true } }],
                'Add C, F and G chords at bars 1, 2 and 3 and mute the Drums'
            );

            expect(result).toMatchObject({ status: 'rejected' });
            expect(JSON.stringify(result)).toContain('The request asks for chords the plan does not add');
            expect(result).not.toHaveProperty('actions');
        });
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
