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
        'deleteTime',
        'delete bars 5 to 8',
        { range: { startBar: 5, endBar: 8 } },
        { type: 'deleteTime', payload: { startBeat: 16, endBeat: 32 } },
    ],
    [
        'duplicateTimeRange',
        'duplicate bars 5 to 8',
        { range: { startBar: 5, endBar: 8 } },
        { type: 'duplicateTimeRange', payload: { startBeat: 16, endBeat: 32 } },
    ],
    [
        'insertTime',
        'insert 2 bars at bar 9',
        { range: { startBar: 9, endBar: 9 }, durationBars: 2 },
        { type: 'insertTime', payload: { atBeat: 32, durationBeats: 8 } },
    ],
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

const TWO_METER_CHANGES_PROMPT =
    'add a time signature change to 2/4 at bar 5 and add a time signature change to 3/4 at bar 9';

// In 4/4 a bar is four beats, so bar N opens on beat 4 * (N - 1).
describe('timeline edits grounded from their documented prompts', () => {
    it('grounds "delete bars 5 to 8" to beats 16 through 32', () => {
        const result = ground('deleteTime', { range: { startBar: 5, endBar: 8 } }, 'delete bars 5 to 8');

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([{ type: 'deleteTime', payload: { startBeat: 16, endBeat: 32 } }]);
    });

    it('grounds "duplicate bars 5 to 8" to the same beats', () => {
        const result = ground('duplicateTimeRange', { range: { startBar: 5, endBar: 8 } }, 'duplicate bars 5 to 8');

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([{ type: 'duplicateTimeRange', payload: { startBeat: 16, endBeat: 32 } }]);
    });

    it('grounds "insert 2 bars at bar 9" to a two-bar gap at beat 32', () => {
        const result = ground(
            'insertTime',
            { range: { startBar: 9, endBar: 9 }, durationBars: 2 },
            'insert 2 bars at bar 9'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([{ type: 'insertTime', payload: { atBeat: 32, durationBeats: 8 } }]);
    });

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
                { name: 'deleteTime', arguments: { range: { startBar: 9, endBar: 9 } } },
            ],
            'add a time signature change to 2/4 at bar 5 and delete the time at bar 9'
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

    it('still grounds "delete the time at bar 9" as a deleteTime of that bar', () => {
        const result = ground('deleteTime', { range: { startBar: 9, endBar: 9 } }, 'delete the time at bar 9');

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([{ type: 'deleteTime', payload: { startBeat: 32, endBeat: 36 } }]);
    });

    it.each(['delete the time signature change at bar 9', 'remove the time signature change at bar 9'])(
        'grounds "%s" as a removeTimeSignatureChange',
        (prompt) => {
            const result = ground('removeTimeSignatureChange', { range: { startBar: 9, endBar: 9 } }, prompt);

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([{ type: 'removeTimeSignatureChange', payload: { beat: 32 } }]);
        }
    );

    it('refuses a deleteTime call whose range the request states beside a delete of a time signature change', () => {
        const result = ground(
            'deleteTime',
            { range: { startBar: 9, endBar: 12 } },
            'delete the time signature change at bars 9 to 12'
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toHaveLength(1);
    });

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
        ['delete', 'delete the time signature change at bar 9'],
        ['remove', 'remove the time signature change at bar 5'],
    ])('refuses a deleteTime call for a request to %s a time signature change', (_verb, prompt) => {
        const result = ground('deleteTime', { range: { startBar: 9, endBar: 9 } }, prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toHaveLength(1);
    });

    it('refuses an insertTime call for a request to insert a time signature change', () => {
        const result = ground(
            'insertTime',
            { range: { startBar: 9, endBar: 9 }, durationBars: 1 },
            'insert a time signature change at bar 9'
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toHaveLength(1);
    });

    it.each([
        [
            'a delete sent as bars 6 to 9 for a request that states bars 5 to 8',
            'deleteTime',
            { range: { startBar: 6, endBar: 9 } },
            'delete bars 5 to 8',
        ],
        [
            'a duplicate sent as bars 6 to 9 for a request that states bars 5 to 8',
            'duplicateTimeRange',
            { range: { startBar: 6, endBar: 9 } },
            'duplicate bars 5 to 8',
        ],
        [
            'an insert at bar 10 for a request that states bar 9',
            'insertTime',
            { range: { startBar: 10, endBar: 10 }, durationBars: 2 },
            'insert 2 bars at bar 9',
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
    it.each([
        ['delete bars 5 to 8 and import the MP3 file'],
        ['delete bars 5 to 8, the Reverb 2 device is too loud'],
        ['delete bars 5 to 8, thanks'],
    ])('grounds "%s" to bars 5 to 8', (prompt) => {
        const result = groundIn(reverbContext, 'deleteTime', { range: { startBar: 5, endBar: 8 } }, prompt);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([{ type: 'deleteTime', payload: { startBeat: 16, endBeat: 32 } }]);
    });

    it.each(TRAILING_CLAUSE_ROWS)(
        'grounds %s with a trailing %s clause, "%s"',
        (name, _connector, prompt, args, action) => {
            const result = groundIn(reverbContext, name, args, prompt);

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([action]);
        }
    );

    it('still refuses a trailing clause that states a time of its own', () => {
        const result = groundIn(
            reverbContext,
            'deleteTime',
            { range: { startBar: 5, endBar: 8 } },
            'delete bars 5 to 8 and then at bar 12'
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([
            {
                index: 0,
                name: 'deleteTime',
                reason: 'The request states "bars 5 to 8" and "bar 12" for range, which takes exactly one',
            },
        ]);
    });
});

describe('a section named by its ordinal among sections that share its name', () => {
    it.each([['the second chorus'], ['Chorus 2']])(
        'grounds "Delete time in the second chorus" stated as %s to the second Chorus',
        (section) => {
            const result = groundIn(
                twoChorusContext,
                'deleteTime',
                { range: { section } },
                'Delete time in the second chorus'
            );

            expect(result.rejections).toEqual([]);
            expect(result.actions).toEqual([{ type: 'deleteTime', payload: { startBeat: 64, endBeat: 96 } }]);
        }
    );
});
