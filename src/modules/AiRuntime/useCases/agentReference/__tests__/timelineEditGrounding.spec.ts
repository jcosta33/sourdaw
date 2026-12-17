import { describe, expect, it } from 'vitest';

import { type ProjectContext, type ProjectContextClip, type ProjectContextTrack } from '../../../models/ProjectContext';
import { bridgeGroundedLlmToolCalls } from '../bridgeGroundedLlmToolCalls';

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

function track(id: string, name: string, kind: string, clips: ProjectContextClip[]): ProjectContextTrack {
    return {
        id,
        name,
        kind,
        muted: false,
        soloed: false,
        soloSafe: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        automationMode: 'read',
        outputId: 'master',
        clipCount: clips.length,
        deviceCount: 0,
        clips,
        devices: [],
        sends: [],
    };
}

const context: ProjectContext = {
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
    tracks: [track('track-lead', 'Lead', 'midi', [song]), track('master', 'Master', 'master', [])],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'arrange',
    playheadPosition: 0,
};

function ground(name: string, args: Record<string, unknown>, prompt: string) {
    return bridgeGroundedLlmToolCalls({
        calls: [{ name, arguments: args }],
        prompt,
        context,
        markerSignatures: [],
        sectionSignatures: [],
    });
}

function groundCalls(calls: { name: string; arguments: Record<string, unknown> }[], prompt: string) {
    return bridgeGroundedLlmToolCalls({ calls, prompt, context, markerSignatures: [], sectionSignatures: [] });
}

function groundIn(project: ProjectContext, name: string, args: Record<string, unknown>, prompt: string) {
    return bridgeGroundedLlmToolCalls({
        calls: [{ name, arguments: args }],
        prompt,
        context: project,
        markerSignatures: [],
        sectionSignatures: [],
    });
}

/** The same song with a device whose name holds a figure, for a trailing clause that names it. */
const reverbContext: ProjectContext = {
    ...context,
    tracks: [
        {
            ...track('track-lead', 'Lead', 'midi', [song]),
            deviceCount: 1,
            devices: [{ id: 'device-reverb', name: 'Reverb 2', type: 'builtin-reverb', bypassed: false }],
        },
        track('master', 'Master', 'master', []),
    ],
};

/** Two sections share the name Chorus, so only an ordinal tells them apart. */
const twoChorusContext: ProjectContext = {
    ...context,
    tracks: [track('track-lead', 'Lead', 'midi', [{ ...song, endBeat: 128 }]), track('master', 'Master', 'master', [])],
    sections: [
        { id: 'section-chorus-1', name: 'Chorus', startBeat: 0, endBeat: 32 },
        { id: 'section-verse', name: 'Verse', startBeat: 32, endBeat: 64 },
        { id: 'section-chorus-2', name: 'Chorus', startBeat: 64, endBeat: 96 },
    ],
};

/** Each range command's request, the call stating its range, and the action it grounds to. */
const RANGE_COMMAND_REQUESTS = [
    [
        'addTimeSignatureChange',
        'add a time signature change to 3/4 at bar 9',
        { range: { startBar: 9, endBar: 9 }, numerator: 3, denominator: 4 },
        { type: 'addTimeSignatureChange', payload: { beat: 32, numerator: 3, denominator: 4 } },
    ],
    [
        'removeTimeSignatureChange',
        'remove the time signature change at bar 9',
        { range: { startBar: 9, endBar: 9 } },
        { type: 'removeTimeSignatureChange', payload: { beat: 32 } },
    ],
] as const;

/** A clause after the command that states no action and no time, joined by each clause connector. */
const TRAILING_CLAUSES = [
    ['and', ' and import the MP3 file'],
    ['comma', ', the Reverb 2 device is too loud'],
    ['then', ' then import the MP3 file'],
    ['courtesy', ', thanks'],
] as const;

const TRAILING_CLAUSE_ROWS = RANGE_COMMAND_REQUESTS.flatMap(([name, request, args, action]) =>
    TRAILING_CLAUSES.map(([connector, clause]) => [name, connector, `${request}${clause}`, args, action] as const)
);

/** Words in the command's own clause that state no time: courtesy, a request form, a time adverb, an adverb. */
const TIMELESS_WORDINGS: readonly (readonly [string, (request: string) => string])[] = [
    ['"please" before it', (request) => `Please ${request}`],
    ['"please" after it', (request) => `${request} please`],
    ['"please and thanks" after it', (request) => `${request} please and thanks`],
    ['"could you" before it', (request) => `Could you ${request}`],
    ['"now" after it', (request) => `${request} now`],
    ['"for me" after it', (request) => `${request} for me`],
    ['"right" between the verb and the bar', (request) => request.replace(' at bar 9', ' right at bar 9')],
];

const TIMELESS_WORDING_ROWS = RANGE_COMMAND_REQUESTS.flatMap(([name, request, args, action]) =>
    TIMELESS_WORDINGS.map(([wording, word]) => [name, wording, word(request), args, action] as const)
);

/** Words in the command's own clause that state a time or a figure, each with the refusal the guard gives it. */
const TIME_STATING_WORDINGS: readonly (readonly [string, (request: string) => string, string])[] = [
    ['"twice"', (request) => `${request} twice`, 'The request states "twice", a repetition count'],
    ['"once"', (request) => `${request} once`, 'The request states "once", a repetition count'],
    [
        '"at bar 12"',
        (request) => `${request} at bar 12`,
        'The request states "bar 9" and "bar 12" for range, which takes exactly one',
    ],
    ['"for 2 seconds"', (request) => `${request} for 2 seconds`, 'The request states "2 seconds"'],
];

const TIME_STATING_ROWS = RANGE_COMMAND_REQUESTS.flatMap(([name, request, args]) =>
    TIME_STATING_WORDINGS.map(([wording, word, reason]) => [name, wording, word(request), args, reason] as const)
);

const TWO_METER_CHANGES_PROMPT =
    'add a time signature change to 2/4 at bar 5 and add a time signature change to 3/4 at bar 9';

// In 4/4 a bar is four beats, so bar N opens on beat 4 * (N - 1).
describe('timeline edits grounded from their documented prompts', () => {
    it('grounds "add a time signature change to 3/4 at bar 9" to beat 32', () => {
        const result = ground(
            'addTimeSignatureChange',
            { range: { startBar: 9, endBar: 9 }, numerator: 3, denominator: 4 },
            'add a time signature change to 3/4 at bar 9'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([
            { type: 'addTimeSignatureChange', payload: { beat: 32, numerator: 3, denominator: 4 } },
        ]);
    });

    it('refuses the second of two meter changes whose bars the request states, since the first moves the later bar', () => {
        const result = groundCalls(
            [
                {
                    name: 'addTimeSignatureChange',
                    arguments: { range: { startBar: 5, endBar: 5 }, numerator: 2, denominator: 4 },
                },
                {
                    name: 'addTimeSignatureChange',
                    arguments: { range: { startBar: 9, endBar: 9 }, numerator: 3, denominator: 4 },
                },
            ],
            TWO_METER_CHANGES_PROMPT
        );

        expect(result.actions.map((action) => action.payload)).toEqual([{ beat: 16, numerator: 2, denominator: 4 }]);
        expect(result.rejections).toEqual([
            {
                index: 1,
                name: 'addTimeSignatureChange',
                reason: 'An earlier meter change in this request moves the bars after it; make one meter change per request or state the position in beats',
            },
        ]);
    });

    it('refuses a later bar-stated timeline edit after a meter change', () => {
        const result = groundCalls(
            [
                {
                    name: 'addTimeSignatureChange',
                    arguments: { range: { startBar: 5, endBar: 5 }, numerator: 2, denominator: 4 },
                },
                { name: 'removeTimeSignatureChange', arguments: { range: { startBar: 9, endBar: 9 } } },
            ],
            'add a time signature change to 2/4 at bar 5 and remove the time signature change at bar 9'
        );

        expect(result.rejections.map((rejected) => rejected.index)).toEqual([1]);
    });

    it('still grounds a single meter change at bar 9', () => {
        const result = groundCalls(
            [
                {
                    name: 'addTimeSignatureChange',
                    arguments: { range: { startBar: 9, endBar: 9 }, numerator: 3, denominator: 4 },
                },
            ],
            'add a time signature change to 3/4 at bar 9'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toHaveLength(1);
    });

    it.each(['delete the time signature change at bar 9', 'remove the time signature change at bar 9'])(
        'grounds "%s" as a removeTimeSignatureChange',
        (prompt) => {
            const result = ground('removeTimeSignatureChange', { range: { startBar: 9, endBar: 9 } }, prompt);

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([{ type: 'removeTimeSignatureChange', payload: { beat: 32 } }]);
        }
    );

    it('grounds "insert time signature change to 3/4 at bar 9" as an addTimeSignatureChange', () => {
        const result = ground(
            'addTimeSignatureChange',
            { range: { startBar: 9, endBar: 9 }, numerator: 3, denominator: 4 },
            'insert time signature change to 3/4 at bar 9'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([
            { type: 'addTimeSignatureChange', payload: { beat: 32, numerator: 3, denominator: 4 } },
        ]);
    });

    it.each([
        [
            'a removal at bar 10 for a request that states bar 9',
            'removeTimeSignatureChange',
            { range: { startBar: 10, endBar: 10 } },
            'remove the time signature change at bar 9',
        ],
        [
            'a meter change at bar 10 for a request that states bar 9',
            'addTimeSignatureChange',
            { range: { startBar: 10, endBar: 10 }, numerator: 3, denominator: 4 },
            'add a time signature change to 3/4 at bar 9',
        ],
        [
            'a meter change to 5/4 for a request that states 3/4',
            'addTimeSignatureChange',
            { range: { startBar: 9, endBar: 9 }, numerator: 5, denominator: 4 },
            'add a time signature change to 3/4 at bar 9',
        ],
    ])('refuses %s', (_name, callName, args, prompt) => {
        const result = ground(callName, args, prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toHaveLength(1);
    });
});

describe('a range read from its own command clause', () => {
    it.each(TRAILING_CLAUSE_ROWS)(
        'grounds %s with a trailing %s clause, "%s"',
        (name, _connector, prompt, args, action) => {
            const result = groundIn(reverbContext, name, args, prompt);

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([action]);
        }
    );

    it('reads the bar of a trailing clause the guard gives the command, in "add a time signature change to 3/4, at bar 9"', () => {
        const result = ground(
            'addTimeSignatureChange',
            { range: { startBar: 9, endBar: 9 }, numerator: 3, denominator: 4 },
            'add a time signature change to 3/4, at bar 9'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([
            { type: 'addTimeSignatureChange', payload: { beat: 32, numerator: 3, denominator: 4 } },
        ]);
    });

    it('refuses a second range in a trailing clause the command owns, quoting both', () => {
        const result = ground(
            'removeTimeSignatureChange',
            { range: { startBar: 9, endBar: 9 } },
            'remove the time signature change at bar 9, at bar 13'
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([
            {
                index: 0,
                name: 'removeTimeSignatureChange',
                reason: 'The request states "bar 9" and "bar 13" for range, which takes exactly one',
            },
        ]);
    });

    it('still refuses a trailing clause that states a time of its own', () => {
        const result = groundIn(
            reverbContext,
            'removeTimeSignatureChange',
            { range: { startBar: 9, endBar: 9 } },
            'remove the time signature change at bar 9 and then at bar 12'
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([
            {
                index: 0,
                name: 'removeTimeSignatureChange',
                reason: 'The request states "bar 9" and "bar 12" for range, which takes exactly one',
            },
        ]);
    });
});

describe('a range read apart from words that state no time', () => {
    it.each(TIMELESS_WORDING_ROWS)('grounds %s with %s, "%s"', (name, _wording, prompt, args, action) => {
        const result = ground(name, args, prompt);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([action]);
    });

    it.each(TIME_STATING_ROWS)('still refuses %s with %s, "%s"', (name, _wording, prompt, args, reason) => {
        const result = ground(name, args, prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name, reason: expect.stringContaining(reason) }]);
    });
});

describe('a section named by its ordinal among sections that share its name', () => {
    it.each([['the second chorus'], ['Chorus 2']])(
        'grounds "Remove the time signature change in the second chorus" stated as %s at the second Chorus',
        (section) => {
            const result = groundIn(
                twoChorusContext,
                'removeTimeSignatureChange',
                { range: { section } },
                'Remove the time signature change in the second chorus'
            );

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([{ type: 'removeTimeSignatureChange', payload: { beat: 64 } }]);
        }
    );
});
