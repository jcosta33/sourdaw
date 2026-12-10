import { describe, expect, it } from 'vitest';

import { type ProjectContext, type ProjectContextClip, type ProjectContextTrack } from '../../../models/ProjectContext';
import { bridgeGroundedLlmToolCalls } from '../bridgeGroundedLlmToolCalls';
import { UNREAD_FIGURE_SHAPES } from '../groundingStrategies/readUnreadFigures';
import { TIME_POSITION_ANCHORS } from '../groundingStrategies/timePositionAnchors';

type Call = { name: string; arguments: Record<string, unknown> };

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

function clip(id: string, name: string, type: 'audio' | 'midi'): ProjectContextClip {
    return { id, name, type, startBeat: 0, endBeat: 8, gain: 1, locked: false, noteCount: type === 'midi' ? 4 : 0 };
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
    sections: [
        { id: 'section-chorus', name: 'Chorus', startBeat: 0, endBeat: 32 },
        { id: 'section-verse-2', name: 'Verse 2', startBeat: 32, endBeat: 64 },
        { id: 'section-finish', name: 'Big Finish', startBeat: 64, endBeat: 96 },
    ],
    automationLanes: [
        {
            id: 'lane-cutoff',
            trackId: 'track-keys',
            parameterId: 'cutoff',
            name: 'Cutoff 4',
            enabled: true,
            minValue: 0,
            maxValue: 1,
            points: [],
        },
    ],
    tracks: [
        track('track-keys', 'Keys', 'midi', []),
        {
            ...track('track-vocals', 'Vocals', 'audio', [{ ...clip('clip-verse', 'Verse', 'audio'), endBeat: 96 }]),
            deviceCount: 2,
            devices: [
                { id: 'device-reverb', name: 'Reverb 2', type: 'builtin-reverb', bypassed: false },
                { id: 'device-finish-verb', name: 'Big Finish Verb', type: 'builtin-reverb', bypassed: false },
            ],
        },
        track('track-drums', 'Drums', 'audio', [
            clip('clip-drum-beat', 'Drum Beat', 'audio'),
            clip('clip-bounce-3', 'Bounce 3', 'audio'),
            clip('clip-over-top', 'Over The Top', 'audio'),
        ]),
        track('track-beats', 'Beats', 'audio', []),
        track('track-take-2', 'Take 2', 'audio', []),
        track('master', 'Master', 'master', []),
    ],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'arrange',
    playheadPosition: 0,
};

function ground(calls: readonly Call[], prompt: string) {
    return bridgeGroundedLlmToolCalls({
        calls: [...calls],
        prompt,
        context,
        markerSignatures: [],
        sectionSignatures: [],
    });
}

const BAR_NINE = { startBar: 9, endBar: 9 };
const BARS_FIVE_TO_EIGHT = { range: { startBar: 5, endBar: 8 } };
const DELETED_BARS_FIVE_TO_EIGHT = { type: 'deleteTime', payload: { startBeat: 16, endBeat: 32 } };

const RANGE_FORMS = 'range takes only a bar position, a range of bars, a range of beats or a section or marker';
const SINGLE_POINT_FORMS = 'range takes only a bar position or a section or marker';
const FIGURE = 'a figure or number word';
const WORDS = 'a time phrase in words';
const SECOND_CHORUS_REFUSAL = 'Provider value range does not match the user request';

function cannotHonour(phrase: string, label: string, takes?: string): string {
    const refusal = `The request states "${phrase}", ${label}, which this command cannot honour`;
    return takes === undefined ? refusal : `${refusal}; ${takes}`;
}

/** A figure a delete of bars 5 to 8 leaves unconsumed, which its range cannot take. */
function deleteCannotHonour(phrase: string, label = FIGURE): string {
    return cannotHonour(phrase, label, RANGE_FORMS);
}

function twoForOne(first: string, second: string, argument: string): string {
    return `The request states "${first}" and "${second}" for ${argument}, which takes exactly one`;
}

function unconsumed(phrase: string, label: string): string {
    return `The request states "${phrase}", ${label}, which no command in it consumes`;
}

// Issue #7980 rows 26-30: a time phrase in a clause before the command is the request's, never dropped.
describe('the whole-request time-phrase guard', () => {
    it.each([
        [
            26,
            'In the chorus, delete bars 1 to 4',
            'deleteTime',
            { range: { startBar: 1, endBar: 4 } },
            twoForOne('chorus', 'bars 1 to 4', 'range'),
        ],
        [
            27,
            'For 2 seconds, duplicate bars 5 to 8',
            'duplicateTimeRange',
            { range: { startBar: 5, endBar: 8 } },
            cannotHonour('2 seconds', 'a clock time', RANGE_FORMS),
        ],
        [
            28,
            'In the chorus, insert 2 bars at bar 9',
            'insertTime',
            { range: BAR_NINE, durationBars: 2 },
            twoForOne('chorus', 'bar 9', 'range'),
        ],
        [
            29,
            'For 2 seconds, add a time signature change to 3/4 at bar 9',
            'addTimeSignatureChange',
            { range: BAR_NINE, numerator: 3, denominator: 4 },
            cannotHonour('2 seconds', 'a clock time', SINGLE_POINT_FORMS),
        ],
        [
            30,
            'For two bars, remove the time signature change at bar 9',
            'removeTimeSignatureChange',
            { range: BAR_NINE },
            cannotHonour('two bars', 'a time phrase in words', SINGLE_POINT_FORMS),
        ],
    ])('refuses row %i, "%s", naming the phrase', (_row, prompt, name, args, reason) => {
        const result = ground([{ name, arguments: args }], prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name, reason }]);
    });

    it('refuses an insert whose clause runs on to another object with no verb of its own', () => {
        const result = ground(
            [{ name: 'insertTime', arguments: { range: BAR_NINE, durationBars: 2 } }],
            'insert time at bar 9, the Drum Beat clip 2 bars'
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([
            { index: 0, name: 'insertTime', reason: unconsumed('2 bars', 'a count of bars') },
        ]);
    });
});

/**
 * One row per shape of figure or time a request can write: each is a real prompt whose provider call omits the
 * time, and the guard fails closed on the figure the command leaves unconsumed, quoting it.
 */
const UNCONSUMED_FIGURE_ROWS = [
    ['figure', 'delete bars 5 to 8 at 16', 'deleteTime', BARS_FIVE_TO_EIGHT, deleteCannotHonour('16')],
    [
        'figure',
        'duplicate bars 5 to 8, 3 times',
        'duplicateTimeRange',
        BARS_FIVE_TO_EIGHT,
        cannotHonour('3', FIGURE, RANGE_FORMS),
    ],
    ['clock', 'delete bars 5 to 8 at 1:30', 'deleteTime', BARS_FIVE_TO_EIGHT, deleteCannotHonour('1:30')],
    [
        'clock',
        'delete bars 5 to 8 from 1:30 to 2:00',
        'deleteTime',
        BARS_FIVE_TO_EIGHT,
        deleteCannotHonour('1:30 to 2:00'),
    ],
    ['clock', 'delete bars 5 to 8 after 0:45.5', 'deleteTime', BARS_FIVE_TO_EIGHT, deleteCannotHonour('0:45.5')],
    ['position', 'delete bars 5 to 8 at 1.3.2', 'deleteTime', BARS_FIVE_TO_EIGHT, deleteCannotHonour('1.3.2')],
    ['ratio', 'delete bars 5 to 8 in 3/4', 'deleteTime', BARS_FIVE_TO_EIGHT, deleteCannotHonour('3/4')],
    [
        'unit',
        'delete bars 5 to 8 at 90 seconds',
        'deleteTime',
        BARS_FIVE_TO_EIGHT,
        deleteCannotHonour('90 seconds', 'a clock time'),
    ],
    ['ordinal', 'delete bars 5 to 8 after the 3rd', 'deleteTime', BARS_FIVE_TO_EIGHT, deleteCannotHonour('3rd')],
    [
        'ordinal-word',
        'delete bars 5 to 8 from the third',
        'deleteTime',
        BARS_FIVE_TO_EIGHT,
        deleteCannotHonour('third'),
    ],
    [
        'ordinal-word',
        'remove the time signature change at bar 9 on the second',
        'removeTimeSignatureChange',
        { range: BAR_NINE },
        cannotHonour('second', FIGURE, SINGLE_POINT_FORMS),
    ],
    ['number-word', 'delete bars 5 to 8 after twelve', 'deleteTime', BARS_FIVE_TO_EIGHT, deleteCannotHonour('twelve')],
    ['number-word', 'delete bars 5 to 8 from two', 'deleteTime', BARS_FIVE_TO_EIGHT, deleteCannotHonour('two')],
    [
        'fraction-word',
        'delete bars 5 to 8 for the last quarter',
        'deleteTime',
        BARS_FIVE_TO_EIGHT,
        deleteCannotHonour('the last quarter'),
    ],
    [
        'fraction',
        'delete bars 5 to 8 for half a bar',
        'deleteTime',
        BARS_FIVE_TO_EIGHT,
        deleteCannotHonour('half a bar', WORDS),
    ],
    [
        'fraction',
        'delete bars 5 to 8 a quarter note later',
        'deleteTime',
        BARS_FIVE_TO_EIGHT,
        deleteCannotHonour('quarter note', WORDS),
    ],
    ['range', 'delete bars 5 to 8 from 12 to 16', 'deleteTime', BARS_FIVE_TO_EIGHT, deleteCannotHonour('12 to 16')],
    ['range', 'delete bars 5 to 8 through 16', 'deleteTime', BARS_FIVE_TO_EIGHT, deleteCannotHonour('through 16')],
    ['range', 'delete bars 5 to 8 until 20', 'deleteTime', BARS_FIVE_TO_EIGHT, deleteCannotHonour('until 20')],
    ['range', 'delete bars 5 to 8 of the last 4', 'deleteTime', BARS_FIVE_TO_EIGHT, deleteCannotHonour('the last 4')],
    [
        'continuation',
        'delete bars 5 to 8 and 12 to 16',
        'deleteTime',
        BARS_FIVE_TO_EIGHT,
        twoForOne('bars 5 to 8', '12 to 16', 'range'),
    ],
    [
        'continuation',
        'duplicate bars 1 to 4, 9 to 12',
        'duplicateTimeRange',
        { range: { startBar: 1, endBar: 4 } },
        twoForOne('bars 1 to 4', '9 to 12', 'range'),
    ],
    ['figure', 'delete bars 5 to 8 at ２１', 'deleteTime', BARS_FIVE_TO_EIGHT, deleteCannotHonour('２１')],
    ['figure', 'delete bars 5 to 8 at ٣', 'deleteTime', BARS_FIVE_TO_EIGHT, deleteCannotHonour('٣')],
    ['figure', 'delete bars 5 to 8 at 𝟏𝟐', 'deleteTime', BARS_FIVE_TO_EIGHT, deleteCannotHonour('𝟏𝟐')],
    ['figure', 'delete bars 5 to 8 after 5²', 'deleteTime', BARS_FIVE_TO_EIGHT, deleteCannotHonour('5²')],
    ['ratio', 'delete bars 5 to 8 at ⅓', 'deleteTime', BARS_FIVE_TO_EIGHT, deleteCannotHonour('⅓')],
    ['ordinal', 'delete bars 5 to 8 from the ３rd', 'deleteTime', BARS_FIVE_TO_EIGHT, deleteCannotHonour('３rd')],
    ['unit-figure', 'delete bars 5 to 8 at bar3', 'deleteTime', BARS_FIVE_TO_EIGHT, deleteCannotHonour('bar3')],
    ['unit-figure', 'delete bars 5 to 8 from beat2', 'deleteTime', BARS_FIVE_TO_EIGHT, deleteCannotHonour('beat2')],
    [
        'unit',
        'delete bars 5 to 8 for 3bars',
        'deleteTime',
        BARS_FIVE_TO_EIGHT,
        deleteCannotHonour('3bars', 'a count of bars'),
    ],
] as const;

describe('a figure the guarded command leaves unconsumed', () => {
    it.each(UNCONSUMED_FIGURE_ROWS)('refuses a %s shape in "%s", quoting it', (_shape, prompt, name, args, reason) => {
        const result = ground([{ name, arguments: args }], prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name, reason }]);
    });

    it('has a row for every shape the unread-figure reader reads', () => {
        const rowShapes = new Set<string>(UNCONSUMED_FIGURE_ROWS.map(([shape]) => shape));

        expect(UNREAD_FIGURE_SHAPES.map(({ shape }) => shape).filter((shape) => !rowShapes.has(shape))).toEqual([]);
    });
});

/** One row per family of the position-anchor lexicon: a place on the timeline stated in words. */
const POSITION_ANCHOR_ROWS = [
    ['playhead', 'delete bars 5 to 8 at the playhead', 'at the playhead'],
    ['playhead', 'delete bars 5 to 8 at the cursor', 'at the cursor'],
    ['here-and-now', 'delete bars 5 to 8 from here', 'from here'],
    ['here-and-now', 'delete bars 5 to 8 from now on', 'from now on'],
    ['selection', 'delete bars 5 to 8 in the selection', 'in the selection'],
    ['selection', 'delete bars 5 to 8 in the selected range', 'in the selected range'],
    ['loop', 'delete bars 5 to 8 on the loop', 'on the loop'],
    ['loop', 'delete bars 5 to 8 within the loop region', 'within the loop region'],
    ['song-boundary', 'delete bars 5 to 8 at the end', 'at the end'],
    ['song-boundary', 'delete bars 5 to 8 from the top', 'from the top'],
    ['song-boundary', 'delete bars 5 to 8 until the end', 'until the end'],
    ['song-boundary', 'delete bars 5 to 8 for the rest of the song', 'for the rest of the song'],
    ['marker', 'delete bars 5 to 8 after the next marker', 'after the next marker'],
    ['marker', 'delete bars 5 to 8 at locator 2', 'at locator 2'],
    ['musical-event', 'delete bars 5 to 8 after the fill', 'after the fill'],
] as const;

describe('a position or stretch stated in words', () => {
    it.each(POSITION_ANCHOR_ROWS)('refuses a %s anchor in "%s", quoting it', (_family, prompt, phrase) => {
        const result = ground([{ name: 'deleteTime', arguments: BARS_FIVE_TO_EIGHT }], prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([
            { index: 0, name: 'deleteTime', reason: cannotHonour(phrase, WORDS, RANGE_FORMS) },
        ]);
    });

    it('has a row for every family of the position-anchor lexicon', () => {
        const rowFamilies = new Set<string>(POSITION_ANCHOR_ROWS.map(([family]) => family));

        expect(TIME_POSITION_ANCHORS.map(({ family }) => family).filter((family) => !rowFamilies.has(family))).toEqual(
            []
        );
    });
});

describe('a section or marker read with the ordinal before it', () => {
    it.each([
        ['delete bars 5 to 8 in the second chorus', 'deleteTime', BARS_FIVE_TO_EIGHT, 'bars 5 to 8', 'second chorus'],
        [
            'duplicate bars 5 to 8 in the 2nd chorus',
            'duplicateTimeRange',
            BARS_FIVE_TO_EIGHT,
            'bars 5 to 8',
            '2nd chorus',
        ],
        [
            'delete bars 5 to 8 before the last Big Finish',
            'deleteTime',
            BARS_FIVE_TO_EIGHT,
            'bars 5 to 8',
            'last Big Finish',
        ],
        [
            'remove the time signature change at bar 9 after the previous Verse 2',
            'removeTimeSignatureChange',
            { range: BAR_NINE },
            'bar 9',
            'previous Verse 2',
        ],
    ])('refuses "%s" quoting the place with its ordinal', (prompt, name, args, stated, place) => {
        const result = ground([{ name, arguments: args }], prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name, reason: twoForOne(stated, place, 'range') }]);
    });

    it('leaves a second chorus the project does not hold to the range law, never grounding the one Chorus', () => {
        const result = ground(
            [{ name: 'deleteTime', arguments: { range: { section: 'Chorus' } } }],
            'Delete time in the second chorus'
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: 'deleteTime', reason: SECOND_CHORUS_REFUSAL }]);
    });
});

describe('time phrases a command consumes, and object names holding a time word', () => {
    it.each([
        ['delete bars 5 to 8', 'deleteTime', BARS_FIVE_TO_EIGHT, DELETED_BARS_FIVE_TO_EIGHT],
        [
            'delete time in the last 4 bars before Big Finish',
            'deleteTime',
            { range: { section: 'Big Finish', barsBefore: 4 } },
            { type: 'deleteTime', payload: { startBeat: 48, endBeat: 64 } },
        ],
        [
            'insert 2 bars at bar 9',
            'insertTime',
            { range: BAR_NINE, durationBars: 2 },
            { type: 'insertTime', payload: { atBeat: 32, durationBeats: 8 } },
        ],
        [
            'add a time signature change to 3/4 at bar 9',
            'addTimeSignatureChange',
            { range: BAR_NINE, numerator: 3, denominator: 4 },
            { type: 'addTimeSignatureChange', payload: { beat: 32, numerator: 3, denominator: 4 } },
        ],
        [
            'remove the time signature change at bar 9',
            'removeTimeSignatureChange',
            { range: BAR_NINE },
            { type: 'removeTimeSignatureChange', payload: { beat: 32 } },
        ],
        [
            'add a time signature change to 3/4 at bar 5',
            'addTimeSignatureChange',
            { range: { startBar: 5, endBar: 5 }, numerator: 3, denominator: 4 },
            { type: 'addTimeSignatureChange', payload: { beat: 16, numerator: 3, denominator: 4 } },
        ],
        [
            'The Drum Beat clip is too busy, delete bars 5 to 8',
            'deleteTime',
            BARS_FIVE_TO_EIGHT,
            DELETED_BARS_FIVE_TO_EIGHT,
        ],
        [
            'The Beats track is too loud, delete bars 5 to 8',
            'deleteTime',
            BARS_FIVE_TO_EIGHT,
            DELETED_BARS_FIVE_TO_EIGHT,
        ],
        [
            'The Take 2 track is too loud, delete bars 5 to 8',
            'deleteTime',
            BARS_FIVE_TO_EIGHT,
            DELETED_BARS_FIVE_TO_EIGHT,
        ],
        [
            'The Bounce 3 clip is too loud, delete bars 5 to 8',
            'deleteTime',
            BARS_FIVE_TO_EIGHT,
            DELETED_BARS_FIVE_TO_EIGHT,
        ],
        [
            'The Over The Top clip is too loud, delete bars 5 to 8',
            'deleteTime',
            BARS_FIVE_TO_EIGHT,
            DELETED_BARS_FIVE_TO_EIGHT,
        ],
        [
            'Delete time in the chorus',
            'deleteTime',
            { range: { section: 'Chorus' } },
            { type: 'deleteTime', payload: { startBeat: 0, endBeat: 32 } },
        ],
        [
            'Delete time in the first chorus',
            'deleteTime',
            { range: { section: 'Chorus' } },
            { type: 'deleteTime', payload: { startBeat: 0, endBeat: 32 } },
        ],
        [
            'The Reverb 2 device is too loud, delete bars 5 to 8',
            'deleteTime',
            BARS_FIVE_TO_EIGHT,
            DELETED_BARS_FIVE_TO_EIGHT,
        ],
        [
            'The Big Finish Verb device is too loud, delete bars 5 to 8',
            'deleteTime',
            BARS_FIVE_TO_EIGHT,
            DELETED_BARS_FIVE_TO_EIGHT,
        ],
        [
            'The Cutoff 4 lane is too busy, delete bars 5 to 8',
            'deleteTime',
            BARS_FIVE_TO_EIGHT,
            DELETED_BARS_FIVE_TO_EIGHT,
        ],
        ['Import the MP3 file, then delete bars 5 to 8', 'deleteTime', BARS_FIVE_TO_EIGHT, DELETED_BARS_FIVE_TO_EIGHT],
        ['delete bars 5 to 8, it has a 4x4 feel', 'deleteTime', BARS_FIVE_TO_EIGHT, DELETED_BARS_FIVE_TO_EIGHT],
        [
            'delete time in Verse 2',
            'deleteTime',
            { range: { section: 'Verse 2' } },
            { type: 'deleteTime', payload: { startBeat: 32, endBeat: 64 } },
        ],
    ])('grounds "%s" as stated', (prompt, name, args, action) => {
        const result = ground([{ name, arguments: args }], prompt);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([action]);
    });

    it('leaves the range another command in the request consumes with that command', () => {
        const result = ground(
            [
                { name: 'deleteTime', arguments: BARS_FIVE_TO_EIGHT },
                { name: 'insertTime', arguments: { range: BAR_NINE, durationBars: 2 } },
            ],
            'delete bars 5 to 8 and insert 2 bars at bar 9'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([
            DELETED_BARS_FIVE_TO_EIGHT,
            { type: 'insertTime', payload: { atBeat: 32, durationBeats: 8 } },
        ]);
    });
});
