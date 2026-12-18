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
        track('track-bus-13', 'Bus 13', 'bus', []),
        track('master', 'Master', 'master', []),
    ],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'arrange',
    playheadPosition: 0,
};

/** The project with a track whose name holds a section's name and a clip whose name holds a bar. */
const namedTimeContext: ProjectContext = {
    ...context,
    tracks: [
        ...context.tracks,
        track('track-chorus-lead', 'Chorus Lead', 'audio', [
            { ...clip('clip-break', 'Break at bar 9', 'audio'), endBeat: 96 },
        ]),
    ],
};

function ground(calls: readonly Call[], prompt: string, project: ProjectContext = context) {
    return bridgeGroundedLlmToolCalls({
        calls: [...calls],
        prompt,
        context: project,
        markerSignatures: [],
        sectionSignatures: [],
    });
}

const BAR_FIVE = { startBar: 5, endBar: 5 };
const BAR_NINE = { startBar: 9, endBar: 9 };
const REMOVAL = 'removeTimeSignatureChange';
const REMOVE = 'remove the time signature change at bar 9';
const REMOVAL_AT_BAR_NINE = { range: BAR_NINE };
const REMOVED_AT_BAR_NINE = { type: 'removeTimeSignatureChange', payload: { beat: 32 } };

const SINGLE_POINT_FORMS = 'range takes only a bar position or a section or marker';
const FIGURE = 'a figure or number word';
const WORDS = 'a time phrase in words';
const REPETITION = 'a repetition count';
const RANGE_MISMATCH = 'Provider value range does not match the user request';
const METER_CHANGE = 'addTimeSignatureChange';
const METER_AT_BAR_NINE = { range: BAR_NINE, numerator: 3, denominator: 4 };

function cannotHonour(phrase: string, label: string, takes?: string): string {
    const refusal = `The request states "${phrase}", ${label}, which this command cannot honour`;
    return takes === undefined ? refusal : `${refusal}; ${takes}`;
}

/** A figure a removal of the meter change at bar 9 leaves unconsumed, which its range cannot take. */
function removalCannotHonour(phrase: string, label = FIGURE): string {
    return cannotHonour(phrase, label, SINGLE_POINT_FORMS);
}

function twoForOne(first: string, second: string, argument: string): string {
    return `The request states "${first}" and "${second}" for ${argument}, which takes exactly one`;
}

function unconsumed(phrase: string, label: string): string {
    return `The request states "${phrase}", ${label}, which no command in it consumes`;
}

function uncalled(phrase: string, label: string): string {
    return `The request states "${phrase}", ${label}, for a command no call in this batch carries`;
}

// Issue #7980 rows 26-30: a time phrase in a clause before the command is the request's, never dropped.
describe('the whole-request time-phrase guard', () => {
    // Rows 26 to 28 name a delete, a duplicate and an insert, which stay off the agent until the ids they create
    // are pinned (#8054), so the provider call is refused before any time phrase is read.
    it.each([
        [26, 'In the chorus, delete bars 1 to 4', 'deleteTime', { range: { startBar: 1, endBar: 4 } }],
        [27, 'For 2 seconds, duplicate bars 5 to 8', 'duplicateTimeRange', { range: { startBar: 5, endBar: 8 } }],
        [28, 'In the chorus, insert 2 bars at bar 9', 'insertTime', { range: BAR_NINE, durationBars: 2 }],
    ])('refuses row %i, "%s", as no agent command', (_row, prompt, name, args) => {
        const result = ground([{ name, arguments: args }], prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toMatchObject([{ index: 0, name }]);
    });

    it.each([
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

    it.each([
        [`${REMOVE}, make it 8 bars long`, unconsumed('8 bars', 'a count of bars')],
        [`${REMOVE}, make it 3 times`, unconsumed('3 times', REPETITION)],
        [`${REMOVE}, make it 4/4`, unconsumed('4/4', FIGURE)],
    ])('refuses "%s", whose command clause resolves no action, as consumed by no command', (prompt, reason) => {
        const result = ground([{ name: REMOVAL, arguments: REMOVAL_AT_BAR_NINE }], prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: REMOVAL, reason }]);
    });

    it('refuses a second meter in the clauses of a command that consumes one', () => {
        const result = ground(
            [{ name: 'addTimeSignatureChange', arguments: { range: BAR_NINE, numerator: 3, denominator: 4 } }],
            'add a time signature change to 3/4 at bar 9, and 5/4 afterwards'
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([
            {
                index: 0,
                name: 'addTimeSignatureChange',
                reason: 'The request states "3/4" and "5/4" for numerator and denominator, which state exactly one meter',
            },
        ]);
    });

    it.each([
        [`${REMOVE} and add one at bar 13`, uncalled('bar 13', 'a bar position')],
        [`${REMOVE}, then add one at bar 13`, uncalled('bar 13', 'a bar position')],
        [`${REMOVE} and set the tempo to 120 bpm`, uncalled('120', FIGURE)],
    ])('refuses "%s", whose later command has no call in the batch, quoting its time', (prompt, reason) => {
        const result = ground([{ name: REMOVAL, arguments: REMOVAL_AT_BAR_NINE }], prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: REMOVAL, reason }]);
    });

    it('refuses a count in a clause that runs on to another object with no verb of its own', () => {
        const result = ground(
            [{ name: REMOVAL, arguments: REMOVAL_AT_BAR_NINE }],
            `${REMOVE}, the Drum Beat clip 2 bars`
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([
            { index: 0, name: REMOVAL, reason: unconsumed('2 bars', 'a count of bars') },
        ]);
    });
});

/**
 * One row per shape of figure or time a request can write: each is a real prompt whose provider call omits the
 * time, and the guard fails closed on the figure the command leaves unconsumed, quoting it.
 */
const UNCONSUMED_FIGURE_ROWS = [
    ['figure', `${REMOVE} after 16`, REMOVAL, REMOVAL_AT_BAR_NINE, removalCannotHonour('16')],
    ['repetition', `${REMOVE}, 3 times`, REMOVAL, REMOVAL_AT_BAR_NINE, removalCannotHonour('3 times', REPETITION)],
    ['clock', `${REMOVE} at 1:30`, REMOVAL, REMOVAL_AT_BAR_NINE, removalCannotHonour('1:30')],
    ['clock', `${REMOVE} from 1:30 to 2:00`, REMOVAL, REMOVAL_AT_BAR_NINE, removalCannotHonour('1:30 to 2:00')],
    ['clock', `${REMOVE} after 0:45.5`, REMOVAL, REMOVAL_AT_BAR_NINE, removalCannotHonour('0:45.5')],
    ['position', `${REMOVE} at 1.3.2`, REMOVAL, REMOVAL_AT_BAR_NINE, removalCannotHonour('1.3.2')],
    ['ratio', `${REMOVE} in 3/4`, REMOVAL, REMOVAL_AT_BAR_NINE, removalCannotHonour('3/4')],
    [
        'unit',
        `${REMOVE} at 90 seconds`,
        REMOVAL,
        REMOVAL_AT_BAR_NINE,
        removalCannotHonour('90 seconds', 'a clock time'),
    ],
    ['ordinal', `${REMOVE} after the 3rd`, REMOVAL, REMOVAL_AT_BAR_NINE, removalCannotHonour('3rd')],
    ['ordinal-word', `${REMOVE} from the third`, REMOVAL, REMOVAL_AT_BAR_NINE, removalCannotHonour('third')],
    ['ordinal-word', `${REMOVE} on the second`, REMOVAL, REMOVAL_AT_BAR_NINE, removalCannotHonour('second')],
    ['number-word', `${REMOVE} after twelve`, REMOVAL, REMOVAL_AT_BAR_NINE, removalCannotHonour('twelve')],
    ['number-word', `${REMOVE} from two`, REMOVAL, REMOVAL_AT_BAR_NINE, removalCannotHonour('two')],
    [
        'fraction-word',
        `${REMOVE} for the last quarter`,
        REMOVAL,
        REMOVAL_AT_BAR_NINE,
        removalCannotHonour('the last quarter'),
    ],
    ['fraction', `${REMOVE} for half a bar`, REMOVAL, REMOVAL_AT_BAR_NINE, removalCannotHonour('half a bar', WORDS)],
    [
        'fraction',
        `${REMOVE} a quarter note later`,
        REMOVAL,
        REMOVAL_AT_BAR_NINE,
        removalCannotHonour('quarter note', WORDS),
    ],
    ['range', `${REMOVE} from 12 to 16`, REMOVAL, REMOVAL_AT_BAR_NINE, removalCannotHonour('12 to 16')],
    ['range', `Through 16, ${REMOVE}`, REMOVAL, REMOVAL_AT_BAR_NINE, removalCannotHonour('Through 16')],
    ['range', `Until 20, ${REMOVE}`, REMOVAL, REMOVAL_AT_BAR_NINE, removalCannotHonour('Until 20')],
    ['range', `${REMOVE} of the last 4`, REMOVAL, REMOVAL_AT_BAR_NINE, removalCannotHonour('the last 4')],
    ['continuation', `${REMOVE} and 12`, REMOVAL, REMOVAL_AT_BAR_NINE, twoForOne('bar 9', '12', 'range')],
    ['continuation', `${REMOVE}, 12`, REMOVAL, REMOVAL_AT_BAR_NINE, twoForOne('bar 9', '12', 'range')],
    ['figure', `${REMOVE} after ２１`, REMOVAL, REMOVAL_AT_BAR_NINE, removalCannotHonour('２１')],
    ['figure', `${REMOVE} after ٣`, REMOVAL, REMOVAL_AT_BAR_NINE, removalCannotHonour('٣')],
    ['figure', `${REMOVE} after 𝟏𝟐`, REMOVAL, REMOVAL_AT_BAR_NINE, removalCannotHonour('𝟏𝟐')],
    ['figure', `${REMOVE} after 5²`, REMOVAL, REMOVAL_AT_BAR_NINE, removalCannotHonour('5²')],
    ['ratio', `${REMOVE} at ⅓`, REMOVAL, REMOVAL_AT_BAR_NINE, removalCannotHonour('⅓')],
    ['ordinal', `${REMOVE} from the ３rd`, REMOVAL, REMOVAL_AT_BAR_NINE, removalCannotHonour('３rd')],
    ['unit-figure', `${REMOVE} after bar3`, REMOVAL, REMOVAL_AT_BAR_NINE, removalCannotHonour('bar3')],
    ['unit-figure', `${REMOVE} from beat2`, REMOVAL, REMOVAL_AT_BAR_NINE, removalCannotHonour('beat2')],
    ['unit', `${REMOVE} for 3bars`, REMOVAL, REMOVAL_AT_BAR_NINE, removalCannotHonour('3bars', 'a count of bars')],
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
    ['playhead', `${REMOVE} at the playhead`, 'at the playhead'],
    ['playhead', `${REMOVE} at the cursor`, 'at the cursor'],
    ['here-and-now', `${REMOVE} from here`, 'from here'],
    ['here-and-now', `${REMOVE} from now on`, 'from now on'],
    ['selection', `${REMOVE} in the selection`, 'in the selection'],
    ['selection', `${REMOVE} in the selected range`, 'in the selected range'],
    ['loop', `${REMOVE} on the loop`, 'on the loop'],
    ['loop', `${REMOVE} within the loop region`, 'within the loop region'],
    ['song-boundary', `${REMOVE} at the end`, 'at the end'],
    ['song-boundary', `${REMOVE} from the top`, 'from the top'],
    ['song-boundary', `${REMOVE} until the end`, 'until the end'],
    ['song-boundary', `${REMOVE} for the rest of the song`, 'for the rest of the song'],
    ['marker', `${REMOVE} after the next marker`, 'after the next marker'],
    ['marker', `${REMOVE} at locator 2`, 'at locator 2'],
    ['musical-event', `${REMOVE} after the fill`, 'after the fill'],
] as const;

describe('a position or stretch stated in words', () => {
    it.each(POSITION_ANCHOR_ROWS)('refuses a %s anchor in "%s", quoting it', (_family, prompt, phrase) => {
        const result = ground([{ name: REMOVAL, arguments: REMOVAL_AT_BAR_NINE }], prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: REMOVAL, reason: removalCannotHonour(phrase, WORDS) }]);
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
        [`${REMOVE} in the second chorus`, REMOVAL, REMOVAL_AT_BAR_NINE, 'bar 9', 'second chorus'],
        [
            'add a time signature change to 3/4 at bar 9 in the 2nd chorus',
            'addTimeSignatureChange',
            { range: BAR_NINE, numerator: 3, denominator: 4 },
            'bar 9',
            '2nd chorus',
        ],
        [`${REMOVE} before the last Big Finish`, REMOVAL, REMOVAL_AT_BAR_NINE, 'bar 9', 'last Big Finish'],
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
            [{ name: REMOVAL, arguments: { range: { section: 'Chorus' } } }],
            'Remove the time signature change in the second chorus'
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: REMOVAL, reason: RANGE_MISMATCH }]);
    });
});

function cannotHonourTime(phrase: string, label: string): string {
    return `The request states "${phrase}", ${label}, for a command that cannot honour a time`;
}

const MUTE_DRUMS: Call = { name: 'muteTrack', arguments: { trackId: 'track-drums', muted: true } };
const SET_DRUMS_GAIN: Call = { name: 'setTrackGain', arguments: { trackId: 'track-drums', gainDb: -3 } };

describe('a time phrase in the clause of a called command that declares no time phrases', () => {
    it.each([
        [`${REMOVE} and mute the Drums at bar 13`, 'bar 13', 'a bar position'],
        [`${REMOVE} and mute the Drums for 2 seconds`, '2 seconds', 'a clock time'],
        [`${REMOVE}, mute the Drums twice`, 'twice', 'a repetition count'],
        [`${REMOVE} and mute the Drums 3 times`, '3 times', 'a repetition count'],
    ])('refuses "%s", rejecting the removal quoting "%s"', (prompt, phrase, label) => {
        const result = ground([{ name: REMOVAL, arguments: REMOVAL_AT_BAR_NINE }, MUTE_DRUMS], prompt);

        // Calls ground independently; callers refuse the whole batch on any rejection
        // (groundCompiledCommandBatch.ts:185, compilePreviewMeasurementProposal.ts:144).
        expect(result.rejections).toEqual([{ index: 0, name: REMOVAL, reason: cannotHonourTime(phrase, label) }]);
    });

    it.each([
        [`${REMOVE} and mute the Drums at 13`, '13'],
        [`${REMOVE} and mute the Drums from 13`, '13'],
        [`${REMOVE} and mute the Drums from the third`, 'third'],
    ])(
        'refuses "%s", whose figure after a time preposition is no value of the other command, quoting "%s"',
        (prompt, phrase) => {
            const result = ground([{ name: REMOVAL, arguments: REMOVAL_AT_BAR_NINE }, MUTE_DRUMS], prompt);

            expect(result.rejections).toEqual([
                {
                    index: 0,
                    name: REMOVAL,
                    reason: `The request states "${phrase}", a figure or number word, for a command that cannot honour a time`,
                },
            ]);
        }
    );

    it.each([
        [`${REMOVE} and mute the Drums at the "bar 13"`, '"bar 13"'],
        [`${REMOVE} and mute the Drums at - "bar 13"`, '"bar 13"'],
        [`${REMOVE} and mute the Drums at ("bar 13")`, '"bar 13"'],
    ])('refuses "%s", whose quoted time follows a preposition past a determiner or punctuation', (prompt, phrase) => {
        const result = ground([{ name: REMOVAL, arguments: REMOVAL_AT_BAR_NINE }, MUTE_DRUMS], prompt);

        expect(result.rejections).toEqual([
            { index: 0, name: REMOVAL, reason: cannotHonourTime(phrase, 'a quoted time') },
        ]);
    });

    it('refuses a quoted time past a determiner after the meter change own time', () => {
        const result = ground(
            [{ name: METER_CHANGE, arguments: METER_AT_BAR_NINE }],
            'add a time signature change to 3/4 at bar 9 at the "bar 13"'
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([
            { index: 0, name: METER_CHANGE, reason: cannotHonour('"bar 13"', 'a quoted time', SINGLE_POINT_FORMS) },
        ]);
    });

    it.each([
        [`${REMOVE} and mute the Drums a few times`, 'a few times'],
        [`${REMOVE} and mute the Drums a couple of times`, 'a couple of times'],
        [`${REMOVE} and mute the Drums 2x`, '2x'],
        [`${REMOVE} and mute the Drums repeatedly`, 'repeatedly'],
    ])('refuses "%s", whose repetition the other command cannot honour, quoting "%s"', (prompt, phrase) => {
        const result = ground([{ name: REMOVAL, arguments: REMOVAL_AT_BAR_NINE }, MUTE_DRUMS], prompt);

        expect(result.rejections).toEqual([
            { index: 0, name: REMOVAL, reason: cannotHonourTime(phrase, 'a repetition count') },
        ]);
    });

    it('refuses a worded repetition of the meter change itself, quoting it', () => {
        const result = ground(
            [{ name: METER_CHANGE, arguments: METER_AT_BAR_NINE }],
            'add a time signature change to 3/4 at bar 9 a couple of times'
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([
            { index: 0, name: METER_CHANGE, reason: cannotHonour('a couple of times', REPETITION, SINGLE_POINT_FORMS) },
        ]);
    });

    // The refusal is the removal's (index 0), so each row asserts that rejection alone: the other call's own
    // grounding is not what the row claims.
    it.each([
        [`${REMOVE} and mute Bounce 3`, MUTE_DRUMS],
        [`${REMOVE} and set the Drums gain to -3 dB`, SET_DRUMS_GAIN],
        [`${REMOVE} and put the Drums at -6 dB`, SET_DRUMS_GAIN],
        [`${REMOVE} and lower the Drums from -3 to -6 dB`, SET_DRUMS_GAIN],
        [`${REMOVE} and mute track 3`, MUTE_DRUMS],
        [`${REMOVE} and mute the third track`, MUTE_DRUMS],
        [`${REMOVE} and solo Bus 13`, { name: 'soloTrack', arguments: { trackId: 'track-bus-13', soloed: true } }],
        [`${REMOVE} and mute the Drums from the third track to the fourth`, MUTE_DRUMS],
    ])('does not refuse the removal in "%s", whose other command keeps its own figure', (prompt, call) => {
        const result = ground([{ name: REMOVAL, arguments: REMOVAL_AT_BAR_NINE }, call], prompt);

        expect(result.rejections.filter((rejection) => rejection.index === 0)).toEqual([]);
    });

    it('still refuses a repetition of the meter change itself, quoting it', () => {
        const result = ground(
            [{ name: REMOVAL, arguments: { range: BAR_FIVE } }],
            'remove the time signature change at bar 5 twice'
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([
            { index: 0, name: REMOVAL, reason: removalCannotHonour('twice', 'a repetition count') },
        ]);
    });

    it('grounds both commands when the other command states a figure of its own and no time', () => {
        const result = ground(
            [
                { name: REMOVAL, arguments: REMOVAL_AT_BAR_NINE },
                { name: 'setTrackGain', arguments: { trackId: 'track-drums', gainDb: -3 } },
            ],
            `${REMOVE} and set the Drums volume to -3 dB`
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions.map((action) => action.type)).toEqual([REMOVAL, 'setTrackGain']);
    });
});

const SOLO_DRUMS: Call = { name: 'soloTrack', arguments: { trackId: 'track-drums', soloed: true } };

/** The rejections of the removal at bar 9 grounded beside another call. */
function groundRemovalBeside(prompt: string, call: Call) {
    return ground([{ name: REMOVAL, arguments: REMOVAL_AT_BAR_NINE }, call], prompt).rejections;
}

/** The one rejection of the removal that quotes a phrase for a command that cannot honour a time. */
function removalRefusedQuoting(phrase: string, label: string) {
    return [{ index: 0, name: REMOVAL, reason: cannotHonourTime(phrase, label) }];
}

describe('a meter command beside a level command', () => {
    // Index 1 is the level call's own grounding, which is not what these rows claim.
    it.each([
        [`${REMOVE} and set the Drums to -6 dB`, -6],
        [`${REMOVE} and set the Drums gain to -3 dB`, -3],
        [`${REMOVE} and set the Drums volume to -6 dB`, -6],
        [`${REMOVE} and turn the Drums down 3 dB`, -3],
    ])('does not refuse the removal in "%s", whose level clause is its own', (prompt, gainDb) => {
        const result = ground(
            [
                { name: REMOVAL, arguments: REMOVAL_AT_BAR_NINE },
                { name: 'setTrackGain', arguments: { trackId: 'track-drums', gainDb } },
            ],
            prompt
        );

        expect(result.rejections.filter((rejection) => rejection.index === 0)).toEqual([]);
    });
});

describe('a number or ordinal word in a time position beside another command', () => {
    it.each([
        [`${REMOVE} and mute the Drums at one`, 'one'],
        [`${REMOVE} and mute the Drums at the first`, 'first'],
        [`${REMOVE} and mute the Drums at the thirteenth`, 'thirteenth'],
    ])('refuses "%s", quoting "%s"', (prompt, phrase) => {
        expect(groundRemovalBeside(prompt, MUTE_DRUMS)).toEqual(removalRefusedQuoting(phrase, FIGURE));
    });

    it.each([
        [`${REMOVE} and mute the first track`, MUTE_DRUMS],
        [`${REMOVE} and mute track one`, MUTE_DRUMS],
        [`${REMOVE} and solo the second track`, SOLO_DRUMS],
        [`${REMOVE} and mute the Drums at one track`, MUTE_DRUMS],
    ])('does not refuse the removal in "%s"', (prompt, call) => {
        const result = ground([{ name: REMOVAL, arguments: REMOVAL_AT_BAR_NINE }, call], prompt);

        expect(result.rejections.filter((rejection) => rejection.index === 0)).toEqual([]);
    });
});

describe('a figure after on or in beside another command', () => {
    it.each([
        [`${REMOVE} and mute the Drums on the 13th`, '13th'],
        [`${REMOVE} and mute the Drums in 13`, '13'],
    ])('refuses "%s", quoting "%s"', (prompt, phrase) => {
        expect(groundRemovalBeside(prompt, MUTE_DRUMS)).toEqual(removalRefusedQuoting(phrase, FIGURE));
    });

    it.each([
        [`${REMOVE} and mute track 3`, MUTE_DRUMS],
        [`${REMOVE} and set the Drums to -6 dB`, SET_DRUMS_GAIN],
        [
            `${REMOVE} and rename Keys to Take 5`,
            { name: 'renameTrack', arguments: { trackId: 'track-keys', name: 'Take 5' } },
        ],
    ])('does not refuse the removal in "%s"', (prompt, call) => {
        const result = ground([{ name: REMOVAL, arguments: REMOVAL_AT_BAR_NINE }, call], prompt);

        expect(result.rejections.filter((rejection) => rejection.index === 0)).toEqual([]);
    });
});

describe('a hedge or number sign between a time preposition and its figure or quote', () => {
    it.each([
        [`${REMOVE} and mute the Drums at about 13`, '13'],
        [`${REMOVE} and mute the Drums at approximately 13`, '13'],
        [`${REMOVE} and mute the Drums at #13`, '13'],
        [`${REMOVE} and mute the Drums at nearly 13`, '13'],
        [`${REMOVE} and mute the Drums at almost 13`, '13'],
        [`${REMOVE} and mute the Drums at approx. 13`, '13'],
        [`${REMOVE} and mute the Drums at ~13`, '13'],
        [`${REMOVE} and mute the Drums between 13 and 15`, '13'],
    ])('refuses "%s", quoting "%s"', (prompt, phrase) => {
        expect(groundRemovalBeside(prompt, MUTE_DRUMS)).toEqual(removalRefusedQuoting(phrase, FIGURE));
    });

    it.each([
        [`${REMOVE} and mute the Drums at about "bar 13"`, '"bar 13"'],
        [`${REMOVE} and mute the Drums at exactly "13"`, '"13"'],
        [`${REMOVE} and mute the Drums at the "first"`, '"first"'],
        [`${REMOVE} and mute the Drums at "one"`, '"one"'],
    ])('refuses "%s", whose quoted time follows a hedge, quoting %s', (prompt, phrase) => {
        expect(groundRemovalBeside(prompt, MUTE_DRUMS)).toEqual(removalRefusedQuoting(phrase, 'a quoted time'));
    });

    it('refuses a quoted time past a hedge after the meter change own time', () => {
        const result = ground(
            [{ name: METER_CHANGE, arguments: METER_AT_BAR_NINE }],
            'add a time signature change to 3/4 at bar 9 at about "bar 13"'
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([
            { index: 0, name: METER_CHANGE, reason: cannotHonour('"bar 13"', 'a quoted time', SINGLE_POINT_FORMS) },
        ]);
    });
});

describe('a quoted place after a time preposition beside another command', () => {
    it.each([
        [`${REMOVE} and mute the Drums at "the end"`, '"the end"'],
        [`${REMOVE} and mute the Drums until "the Chorus"`, '"the Chorus"'],
    ])('refuses "%s", quoting %s', (prompt, phrase) => {
        expect(groundRemovalBeside(prompt, MUTE_DRUMS)).toEqual(removalRefusedQuoting(phrase, 'a quoted time'));
    });
});

describe('a quoted time after to, on or in', () => {
    it('refuses one when no called command takes a name or label', () => {
        expect(groundRemovalBeside(`${REMOVE} and mute the Drums to "bar 13"`, MUTE_DRUMS)).toEqual(
            removalRefusedQuoting('"bar 13"', 'a quoted time')
        );
    });

    // A section rename cannot stand here for an unrelated reason: "the section" reads as a stated stretch of the
    // song, which the guard refuses in a clause of a command that declares no time. A track rename is the nearest
    // name-taking command that grounds.
    it.each(['bar 13', 'bar 9', '2 bars'])('leaves "%s" to a called command that takes a name', (name) => {
        const result = ground(
            [
                { name: REMOVAL, arguments: REMOVAL_AT_BAR_NINE },
                { name: 'renameTrack', arguments: { trackId: 'track-keys', name } },
            ],
            `${REMOVE} and rename Keys to "${name}"`
        );

        expect(result.rejections).toEqual([]);
    });
});

describe('a repetition beside another command', () => {
    it.each([
        [`${REMOVE} and mute the Drums a couple times`, 'a couple times'],
        [`${REMOVE} and mute the Drums once`, 'once'],
        [`${REMOVE} and mute the Drums 3 more times`, '3 more times'],
        [`${REMOVE} and mute the Drums a handful of times`, 'a handful of times'],
        [`${REMOVE} and mute the Drums one more time`, 'one more time'],
        [`${REMOVE} and mute the Drums 1 more time`, '1 more time'],
        [`${REMOVE} and mute the Drums one time`, 'one time'],
    ])('refuses "%s", quoting "%s"', (prompt, phrase) => {
        expect(groundRemovalBeside(prompt, MUTE_DRUMS)).toEqual(removalRefusedQuoting(phrase, REPETITION));
    });

    it('refuses a repetition of the meter change itself, quoting it', () => {
        const result = ground(
            [{ name: METER_CHANGE, arguments: METER_AT_BAR_NINE }],
            'add a time signature change to 3/4 at bar 9 a couple times'
        );

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([
            { index: 0, name: METER_CHANGE, reason: cannotHonour('a couple times', REPETITION, SINGLE_POINT_FORMS) },
        ]);
    });
});

describe('a figure after a time preposition that a value unit or an object noun answers for', () => {
    // No sign beside the figure: only the unit (or the noun) keeps it the other command's own.
    it.each([
        [`${REMOVE} and set the Drums gain at 6 dB`, SET_DRUMS_GAIN],
        [`${REMOVE} and mute the Drums from 2 tracks`, MUTE_DRUMS],
    ])('does not refuse the removal in "%s"', (prompt, call) => {
        const result = ground([{ name: REMOVAL, arguments: REMOVAL_AT_BAR_NINE }, call], prompt);

        expect(result.rejections.filter((rejection) => rejection.index === 0)).toEqual([]);
    });
});

describe('a quoted time', () => {
    it.each([
        ['add a time signature change to 3/4 at bar 9 for "2 bars"', METER_CHANGE, METER_AT_BAR_NINE, '"2 bars"'],
        ['remove the time signature change at "bar 9"', REMOVAL, REMOVAL_AT_BAR_NINE, '"bar 9"'],
        [`${REMOVE} "twice"`, REMOVAL, REMOVAL_AT_BAR_NINE, '"twice"'],
    ])('refuses "%s", quoting %s as the request wrote it', (prompt, name, args, phrase) => {
        const result = ground([{ name, arguments: args }], prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([
            { index: 0, name, reason: cannotHonour(phrase, 'a quoted time', SINGLE_POINT_FORMS) },
        ]);
    });

    it("refuses a quoted repetition wherever it stands, even as another command's name", () => {
        const result = ground(
            [
                { name: REMOVAL, arguments: REMOVAL_AT_BAR_NINE },
                { name: 'renameTrack', arguments: { trackId: 'track-keys', name: 'twice' } },
            ],
            `${REMOVE} and rename Keys to "twice"`
        );

        expect(result.rejections).toEqual([
            { index: 0, name: REMOVAL, reason: cannotHonourTime('"twice"', 'a quoted time') },
        ]);
    });

    it.each([
        [`${REMOVE} and mute the "Take 2" track`, { trackId: 'track-take-2', muted: true }, 'muteTrack'],
        [`${REMOVE} and rename Keys to "Take 2"`, { trackId: 'track-keys', name: 'Take 2' }, 'renameTrack'],
        [`${REMOVE} and rename Keys to "Intro bar 1"`, { trackId: 'track-keys', name: 'Intro bar 1' }, 'renameTrack'],
        [`${REMOVE} and rename Keys to "2 bars"`, { trackId: 'track-keys', name: '2 bars' }, 'renameTrack'],
    ])('leaves a quoted name that no time position introduces to its command in "%s"', (prompt, args, name) => {
        const result = ground(
            [
                { name: REMOVAL, arguments: REMOVAL_AT_BAR_NINE },
                { name, arguments: args },
            ],
            prompt
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions.map((action) => action.type)).toEqual([REMOVAL, name]);
    });
});

describe('time phrases a command consumes, and object names holding a time word', () => {
    it.each([
        [
            'add a time signature change to 3/4 at bar 9',
            'addTimeSignatureChange',
            { range: BAR_NINE, numerator: 3, denominator: 4 },
            { type: 'addTimeSignatureChange', payload: { beat: 32, numerator: 3, denominator: 4 } },
        ],
        [REMOVE, REMOVAL, REMOVAL_AT_BAR_NINE, REMOVED_AT_BAR_NINE],
        [
            'add a time signature change to 3/4 at bar 5',
            'addTimeSignatureChange',
            { range: { startBar: 5, endBar: 5 }, numerator: 3, denominator: 4 },
            { type: 'addTimeSignatureChange', payload: { beat: 16, numerator: 3, denominator: 4 } },
        ],
        [`The Drum Beat clip is too busy, ${REMOVE}`, REMOVAL, REMOVAL_AT_BAR_NINE, REMOVED_AT_BAR_NINE],
        [`The Beats track is too loud, ${REMOVE}`, REMOVAL, REMOVAL_AT_BAR_NINE, REMOVED_AT_BAR_NINE],
        [`The Take 2 track is too loud, ${REMOVE}`, REMOVAL, REMOVAL_AT_BAR_NINE, REMOVED_AT_BAR_NINE],
        [`The Bounce 3 clip is too loud, ${REMOVE}`, REMOVAL, REMOVAL_AT_BAR_NINE, REMOVED_AT_BAR_NINE],
        [`The Over The Top clip is too loud, ${REMOVE}`, REMOVAL, REMOVAL_AT_BAR_NINE, REMOVED_AT_BAR_NINE],
        [
            'Remove the time signature change in the chorus',
            REMOVAL,
            { range: { section: 'Chorus' } },
            { type: REMOVAL, payload: { beat: 0 } },
        ],
        [
            'Remove the time signature change in the first chorus',
            REMOVAL,
            { range: { section: 'Chorus' } },
            { type: REMOVAL, payload: { beat: 0 } },
        ],
        [`The Reverb 2 device is too loud, ${REMOVE}`, REMOVAL, REMOVAL_AT_BAR_NINE, REMOVED_AT_BAR_NINE],
        [`The Big Finish Verb device is too loud, ${REMOVE}`, REMOVAL, REMOVAL_AT_BAR_NINE, REMOVED_AT_BAR_NINE],
        [`The Cutoff 4 lane is too busy, ${REMOVE}`, REMOVAL, REMOVAL_AT_BAR_NINE, REMOVED_AT_BAR_NINE],
        [`${REMOVE} and mute Bounce 3`, REMOVAL, REMOVAL_AT_BAR_NINE, REMOVED_AT_BAR_NINE],
        [`Import the MP3 file, then ${REMOVE}`, REMOVAL, REMOVAL_AT_BAR_NINE, REMOVED_AT_BAR_NINE],
        [`${REMOVE}, it has a 4x4 feel`, REMOVAL, REMOVAL_AT_BAR_NINE, REMOVED_AT_BAR_NINE],
        [
            'At bar 9, add a time signature change to 3/4',
            'addTimeSignatureChange',
            { range: BAR_NINE, numerator: 3, denominator: 4 },
            { type: 'addTimeSignatureChange', payload: { beat: 32, numerator: 3, denominator: 4 } },
        ],
        ['Please, at bar 9, remove the time signature change', REMOVAL, REMOVAL_AT_BAR_NINE, REMOVED_AT_BAR_NINE],
        [`${REMOVE}, once you get a chance`, REMOVAL, REMOVAL_AT_BAR_NINE, REMOVED_AT_BAR_NINE],
        [`${REMOVE} once you can`, REMOVAL, REMOVAL_AT_BAR_NINE, REMOVED_AT_BAR_NINE],
        [`Once we're done here, ${REMOVE}`, REMOVAL, REMOVAL_AT_BAR_NINE, REMOVED_AT_BAR_NINE],
        [
            'Once that is done, add a time signature change to 3/4 at bar 9',
            'addTimeSignatureChange',
            { range: BAR_NINE, numerator: 3, denominator: 4 },
            { type: 'addTimeSignatureChange', payload: { beat: 32, numerator: 3, denominator: 4 } },
        ],
        [`${REMOVE} once it is saved`, REMOVAL, REMOVAL_AT_BAR_NINE, REMOVED_AT_BAR_NINE],
        [`${REMOVE} once the take is in`, REMOVAL, REMOVAL_AT_BAR_NINE, REMOVED_AT_BAR_NINE],
        [`Once everything is recorded, ${REMOVE}`, REMOVAL, REMOVAL_AT_BAR_NINE, REMOVED_AT_BAR_NINE],
        [
            'remove the time signature change in Verse 2',
            REMOVAL,
            { range: { section: 'Verse 2' } },
            { type: REMOVAL, payload: { beat: 32 } },
        ],
    ])('grounds "%s" as stated', (prompt, name, args, action) => {
        const result = ground([{ name, arguments: args }], prompt);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([action]);
    });

    it.each([
        ['remove the time signature change under the Break at bar 9 clip', REMOVAL, REMOVAL_AT_BAR_NINE],
        ['Remove the time signature change near the clip Break at bar 9', REMOVAL, REMOVAL_AT_BAR_NINE],
        ['remove the time signature change by Break at bar 9', REMOVAL, REMOVAL_AT_BAR_NINE],
        ['add a time signature change to 3/4 under the Break at bar 9 clip', METER_CHANGE, METER_AT_BAR_NINE],
    ])('reads no range from the clip name in "%s"', (prompt, name, args) => {
        const result = ground([{ name, arguments: args }], prompt, namedTimeContext);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name, reason: RANGE_MISMATCH }]);
    });

    it('reads no section from a track name that holds one', () => {
        const result = ground(
            [{ name: METER_CHANGE, arguments: METER_AT_BAR_NINE }],
            'add a time signature change to 3/4 at bar 9 in the Chorus Lead track',
            namedTimeContext
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([{ type: METER_CHANGE, payload: { beat: 32, numerator: 3, denominator: 4 } }]);
    });

    it('leaves the range another command in the request consumes with that command', () => {
        const result = ground(
            [
                { name: 'addTimeSignatureChange', arguments: { range: BAR_FIVE, numerator: 3, denominator: 4 } },
                { name: REMOVAL, arguments: { range: { section: 'Verse 2' } } },
            ],
            'add a time signature change to 3/4 at bar 5 and remove the time signature change in Verse 2'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([
            { type: 'addTimeSignatureChange', payload: { beat: 16, numerator: 3, denominator: 4 } },
            { type: REMOVAL, payload: { beat: 32 } },
        ]);
    });
});
