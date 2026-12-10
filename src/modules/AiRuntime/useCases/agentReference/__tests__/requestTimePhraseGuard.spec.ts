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
        track('track-lead', 'Lead', 'midi', [clip('clip-hook', 'Hook', 'midi')]),
        track('track-keys', 'Keys', 'midi', []),
        {
            ...track('track-vocals', 'Vocals', 'audio', [{ ...clip('clip-verse', 'Verse', 'audio'), endBeat: 96 }]),
            deviceCount: 2,
            devices: [
                { id: 'device-reverb', name: 'Reverb 2', type: 'builtin-reverb', bypassed: false },
                { id: 'device-finish-verb', name: 'Big Finish Verb', type: 'builtin-reverb', bypassed: false },
            ],
        },
        { ...track('track-pads', 'Pads', 'audio', []), frozen: true },
        track('track-drums', 'Drums', 'audio', [
            clip('clip-drum-beat', 'Drum Beat', 'audio'),
            clip('clip-bounce-3', 'Bounce 3', 'audio'),
            clip('clip-over-top', 'Over The Top', 'audio'),
        ]),
        { ...track('track-beats', 'Beats', 'audio', []), frozen: true },
        { ...track('track-take-2', 'Take 2', 'audio', []), frozen: true },
        track('master', 'Master', 'master', []),
    ],
    selectedTrackId: null,
    selectedClipId: 'clip-verse',
    selectedClipIds: ['clip-verse'],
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

const SELECTED_CLIP = { clipId: 'clip-verse' };
const PADS = { trackId: 'track-pads' };
const HOOK = { clipId: 'clip-hook' };
const BAR_NINE = { startBar: 9, endBar: 9 };

const RANGE_FORMS = 'range takes only a bar position, a range of bars, a range of beats or a section or marker';
const SINGLE_POINT_FORMS = 'range takes only a bar position or a section or marker';
const FIGURE = 'a figure or number word';
const WORDS = 'a time phrase in words';
const SECTION = 'a section or marker';
const OFF = { enabled: false };
const SECOND_CHORUS_REFUSAL = 'Provider value range does not match the user request';

function cannotHonour(phrase: string, label: string, takes?: string): string {
    const refusal = `The request states "${phrase}", ${label}, which this command cannot honour`;
    return takes === undefined ? refusal : `${refusal}; ${takes}`;
}

function twoForOne(first: string, second: string, argument: string): string {
    return `The request states "${first}" and "${second}" for ${argument}, which takes exactly one`;
}

function unconsumed(phrase: string, label: string): string {
    return `The request states "${phrase}", ${label}, which no command in it consumes`;
}

// Issue #7980 rows 18-30: a time phrase in a clause before the command is the request's, never dropped.
describe('the whole-request time-phrase guard', () => {
    it.each([
        [
            18,
            'In the chorus, reverse the selected clip',
            'reverseClip',
            SELECTED_CLIP,
            cannotHonour('chorus', 'a section or marker'),
        ],
        [
            19,
            'For bars 5 to 8, reverse the selected clip',
            'reverseClip',
            SELECTED_CLIP,
            cannotHonour('bars 5 to 8', 'a range of bars'),
        ],
        [20, 'After bar 8, unfreeze the Pads track', 'unfreezeTrack', PADS, cannotHonour('bar 8', 'a bar position')],
        [
            21,
            'From bar 5 to bar 8, detach pattern instance Hook',
            'detachPatternInstance',
            HOOK,
            cannotHonour('bar 5 to bar 8', 'a range of bars'),
        ],
        [
            22,
            'At bar 3, make a pattern instance of Hook onto the Keys track at beat 2',
            'createPatternInstance',
            { sourceClipId: 'clip-hook', targetTrackId: 'track-keys', startBeat: 2 },
            cannotHonour('bar 3', 'a bar position', 'startBeat takes only a beat position'),
        ],
        [
            23,
            'In bars 1 to 8, clear the chord track',
            'clearChordTrack',
            {},
            cannotHonour('bars 1 to 8', 'a range of bars'),
        ],
        [
            24,
            'Before Big Finish, clear the chord track',
            'clearChordTrack',
            {},
            cannotHonour('Big Finish', 'a section or marker'),
        ],
        [
            25,
            'For the chorus, turn off chord track',
            'toggleChordTrack',
            { enabled: false },
            cannotHonour('chorus', 'a section or marker'),
        ],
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

    it.each([
        ['Clear the chord track except bars 1 to 8', 'bars 1 to 8', 'a range of bars'],
        ['clear the chord track in bars 1 to 8', 'bars 1 to 8', 'a range of bars'],
        ['clear the chord track for the chorus only', 'chorus', 'a section or marker'],
    ])('refuses clearing the whole chord track for "%s"', (prompt, phrase, label) => {
        const result = ground([{ name: 'clearChordTrack', arguments: {} }], prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: 'clearChordTrack', reason: cannotHonour(phrase, label) }]);
    });

    it.each([
        ['turn off chord track except bars 1 to 8', 'bars 1 to 8', 'a range of bars'],
        ['turn off chord track in bars 1 to 8', 'bars 1 to 8', 'a range of bars'],
        ['turn off chord track for the chorus only', 'chorus', 'a section or marker'],
    ])('refuses toggling the whole chord track for "%s"', (prompt, phrase, label) => {
        const result = ground([{ name: 'toggleChordTrack', arguments: { enabled: false } }], prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([
            { index: 0, name: 'toggleChordTrack', reason: cannotHonour(phrase, label) },
        ]);
    });

    it('refuses a chord-track toggle that states no on or off value', () => {
        const result = ground([{ name: 'toggleChordTrack', arguments: {} }], 'turn off chord track');

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name: 'toggleChordTrack', reason: expect.any(String) }]);
    });

    it('refuses a chord-track toggle whose value the request contradicts', () => {
        const result = ground([{ name: 'toggleChordTrack', arguments: { enabled: true } }], 'turn off chord track');

        expect(result.actions).toEqual([]);
        expect(result.rejections).toHaveLength(1);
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
    ['figure', 'unfreeze the Pads track at 16', 'unfreezeTrack', PADS, cannotHonour('16', FIGURE)],
    [
        'figure',
        'make a pattern instance of Hook onto the Keys track at beat 2, 3 times',
        'createPatternInstance',
        { sourceClipId: 'clip-hook', targetTrackId: 'track-keys', startBeat: 2 },
        cannotHonour('3', FIGURE, 'startBeat takes only a beat position'),
    ],
    ['clock', 'unfreeze the Pads track at 1:30', 'unfreezeTrack', PADS, cannotHonour('1:30', FIGURE)],
    ['clock', 'unfreeze the Pads track from 1:30 to 2:00', 'unfreezeTrack', PADS, cannotHonour('1:30 to 2:00', FIGURE)],
    ['clock', 'clear the chord track after 0:45.5', 'clearChordTrack', {}, cannotHonour('0:45.5', FIGURE)],
    [
        'clock',
        'delete bars 5 to 8 at 1:30',
        'deleteTime',
        { range: { startBar: 5, endBar: 8 } },
        cannotHonour('1:30', FIGURE, RANGE_FORMS),
    ],
    ['position', 'reverse the selected clip at 1.3.2', 'reverseClip', SELECTED_CLIP, cannotHonour('1.3.2', FIGURE)],
    ['ratio', 'unfreeze the Pads track in 3/4', 'unfreezeTrack', PADS, cannotHonour('3/4', FIGURE)],
    [
        'unit',
        'detach pattern instance Hook at 90 seconds',
        'detachPatternInstance',
        HOOK,
        cannotHonour('90 seconds', 'a clock time'),
    ],
    ['ordinal', 'turn off chord track after the 3rd', 'toggleChordTrack', OFF, cannotHonour('3rd', FIGURE)],
    [
        'ordinal-word',
        'detach pattern instance Hook from the third',
        'detachPatternInstance',
        HOOK,
        cannotHonour('third', FIGURE),
    ],
    ['ordinal-word', 'unfreeze the Pads track on the second', 'unfreezeTrack', PADS, cannotHonour('second', FIGURE)],
    ['number-word', 'clear the chord track after twelve', 'clearChordTrack', {}, cannotHonour('twelve', FIGURE)],
    ['number-word', 'reverse the selected clip from two', 'reverseClip', SELECTED_CLIP, cannotHonour('two', FIGURE)],
    [
        'fraction-word',
        'clear the chord track for the last quarter',
        'clearChordTrack',
        {},
        cannotHonour('the last quarter', FIGURE),
    ],
    [
        'fraction',
        'unfreeze the Pads track for half a bar',
        'unfreezeTrack',
        PADS,
        cannotHonour('half a bar', 'a time phrase in words'),
    ],
    [
        'fraction',
        'reverse the selected clip a quarter note later',
        'reverseClip',
        SELECTED_CLIP,
        cannotHonour('quarter note', 'a time phrase in words'),
    ],
    ['range', 'unfreeze the Pads track from 12 to 16', 'unfreezeTrack', PADS, cannotHonour('12 to 16', FIGURE)],
    ['range', 'clear the chord track through 16', 'clearChordTrack', {}, cannotHonour('through 16', FIGURE)],
    ['range', 'turn off chord track until 20', 'toggleChordTrack', OFF, cannotHonour('until 20', FIGURE)],
    [
        'range',
        'reverse the last 4 of the selected clip',
        'reverseClip',
        SELECTED_CLIP,
        cannotHonour('the last 4', FIGURE),
    ],
    [
        'continuation',
        'delete bars 5 to 8 and 12 to 16',
        'deleteTime',
        { range: { startBar: 5, endBar: 8 } },
        twoForOne('bars 5 to 8', '12 to 16', 'range'),
    ],
    [
        'continuation',
        'duplicate bars 1 to 4, 9 to 12',
        'duplicateTimeRange',
        { range: { startBar: 1, endBar: 4 } },
        twoForOne('bars 1 to 4', '9 to 12', 'range'),
    ],
    ['figure', 'unfreeze the Pads track at ２１', 'unfreezeTrack', PADS, cannotHonour('２１', FIGURE)],
    ['figure', 'unfreeze the Pads track at ٣', 'unfreezeTrack', PADS, cannotHonour('٣', FIGURE)],
    ['figure', 'clear the chord track at 𝟏𝟐', 'clearChordTrack', {}, cannotHonour('𝟏𝟐', FIGURE)],
    ['figure', 'turn off chord track after 5²', 'toggleChordTrack', OFF, cannotHonour('5²', FIGURE)],
    ['ratio', 'clear the chord track at ⅓', 'clearChordTrack', {}, cannotHonour('⅓', FIGURE)],
    [
        'ordinal',
        'detach pattern instance Hook from the ３rd',
        'detachPatternInstance',
        HOOK,
        cannotHonour('３rd', FIGURE),
    ],
    ['unit-figure', 'unfreeze the Pads track at bar3', 'unfreezeTrack', PADS, cannotHonour('bar3', FIGURE)],
    ['unit-figure', 'clear the chord track from beat2', 'clearChordTrack', {}, cannotHonour('beat2', FIGURE)],
    ['unit', 'unfreeze the Pads track for 3bars', 'unfreezeTrack', PADS, cannotHonour('3bars', 'a count of bars')],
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
    ['playhead', 'turn off chord track at the playhead', 'toggleChordTrack', OFF, 'at the playhead'],
    ['playhead', 'unfreeze the Pads track at the cursor', 'unfreezeTrack', PADS, 'at the cursor'],
    ['here-and-now', 'unfreeze the Pads track from here', 'unfreezeTrack', PADS, 'from here'],
    ['here-and-now', 'clear the chord track from now on', 'clearChordTrack', {}, 'from now on'],
    ['selection', 'clear the chord track in the selection', 'clearChordTrack', {}, 'in the selection'],
    [
        'selection',
        'reverse the selected clip in the selected range',
        'reverseClip',
        SELECTED_CLIP,
        'in the selected range',
    ],
    ['loop', 'turn off chord track on the loop', 'toggleChordTrack', OFF, 'on the loop'],
    ['loop', 'unfreeze the Pads track within the loop region', 'unfreezeTrack', PADS, 'within the loop region'],
    ['song-boundary', 'unfreeze the Pads track at the end', 'unfreezeTrack', PADS, 'at the end'],
    ['song-boundary', 'clear the chord track from the top', 'clearChordTrack', {}, 'from the top'],
    ['song-boundary', 'detach pattern instance Hook until the end', 'detachPatternInstance', HOOK, 'until the end'],
    [
        'song-boundary',
        'unfreeze the Pads track for the rest of the song',
        'unfreezeTrack',
        PADS,
        'for the rest of the song',
    ],
    ['marker', 'clear the chord track after the next marker', 'clearChordTrack', {}, 'after the next marker'],
    ['marker', 'unfreeze the Pads track at locator 2', 'unfreezeTrack', PADS, 'at locator 2'],
    ['musical-event', 'unfreeze the Pads track after the fill', 'unfreezeTrack', PADS, 'after the fill'],
] as const;

describe('a position or stretch stated in words', () => {
    it.each(POSITION_ANCHOR_ROWS)('refuses a %s anchor in "%s", quoting it', (_family, prompt, name, args, phrase) => {
        const result = ground([{ name, arguments: args }], prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name, reason: cannotHonour(phrase, WORDS) }]);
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
        ['reverse the selected clip in the second chorus', 'reverseClip', SELECTED_CLIP, 'second chorus'],
        ['reverse the selected clip in the 2nd chorus', 'reverseClip', SELECTED_CLIP, '2nd chorus'],
        ['clear the chord track before the last Big Finish', 'clearChordTrack', {}, 'last Big Finish'],
        ['unfreeze the Pads track after the previous Verse 2', 'unfreezeTrack', PADS, 'previous Verse 2'],
    ])('refuses "%s" quoting the place with its ordinal', (prompt, name, args, phrase) => {
        const result = ground([{ name, arguments: args }], prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([{ index: 0, name, reason: cannotHonour(phrase, SECTION) }]);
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
        ['reverse the selected clip', 'reverseClip', SELECTED_CLIP, { type: 'reverseClip', payload: SELECTED_CLIP }],
        ['unfreeze the Pads track', 'unfreezeTrack', PADS, { type: 'unfreezeTrack', payload: PADS }],
        ['clear the chord track', 'clearChordTrack', {}, { type: 'clearChordTrack' }],
        [
            'turn off chord track',
            'toggleChordTrack',
            { enabled: false },
            { type: 'toggleChordTrack', payload: { enabled: false } },
        ],
        [
            'delete bars 5 to 8',
            'deleteTime',
            { range: { startBar: 5, endBar: 8 } },
            { type: 'deleteTime', payload: { startBeat: 16, endBeat: 32 } },
        ],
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
            'make a pattern instance of Hook onto the Keys track at beat 16',
            'createPatternInstance',
            { sourceClipId: 'clip-hook', targetTrackId: 'track-keys', startBeat: 16 },
            {
                type: 'createPatternInstance',
                payload: { sourceClipId: 'clip-hook', targetTrackId: 'track-keys', startBeat: 16 },
            },
        ],
        [
            'detach pattern instance Hook',
            'detachPatternInstance',
            HOOK,
            { type: 'detachPatternInstance', payload: HOOK },
        ],
        [
            'reverse the Drum Beat clip',
            'reverseClip',
            { clipId: 'clip-drum-beat' },
            { type: 'reverseClip', payload: { clipId: 'clip-drum-beat' } },
        ],
        [
            'unfreeze the Beats track',
            'unfreezeTrack',
            { trackId: 'track-beats' },
            { type: 'unfreezeTrack', payload: { trackId: 'track-beats' } },
        ],
        [
            'add a time signature change to 3/4 at bar 5',
            'addTimeSignatureChange',
            { range: { startBar: 5, endBar: 5 }, numerator: 3, denominator: 4 },
            { type: 'addTimeSignatureChange', payload: { beat: 16, numerator: 3, denominator: 4 } },
        ],
        [
            'unfreeze the Take 2 track',
            'unfreezeTrack',
            { trackId: 'track-take-2' },
            { type: 'unfreezeTrack', payload: { trackId: 'track-take-2' } },
        ],
        [
            'reverse the Bounce 3 clip',
            'reverseClip',
            { clipId: 'clip-bounce-3' },
            { type: 'reverseClip', payload: { clipId: 'clip-bounce-3' } },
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
            { range: { startBar: 5, endBar: 8 } },
            { type: 'deleteTime', payload: { startBeat: 16, endBeat: 32 } },
        ],
        [
            'unfreeze the Pads track, the Reverb 2 device is too loud',
            'unfreezeTrack',
            PADS,
            { type: 'unfreezeTrack', payload: PADS },
        ],
        [
            'The Big Finish Verb device is too loud, delete bars 5 to 8',
            'deleteTime',
            { range: { startBar: 5, endBar: 8 } },
            { type: 'deleteTime', payload: { startBeat: 16, endBeat: 32 } },
        ],
        [
            'The Cutoff 4 lane is too busy, delete bars 5 to 8',
            'deleteTime',
            { range: { startBar: 5, endBar: 8 } },
            { type: 'deleteTime', payload: { startBeat: 16, endBeat: 32 } },
        ],
        [
            'Import the MP3 file, then delete bars 5 to 8',
            'deleteTime',
            { range: { startBar: 5, endBar: 8 } },
            { type: 'deleteTime', payload: { startBeat: 16, endBeat: 32 } },
        ],
        [
            'reverse the selected clip, it has a 4x4 feel',
            'reverseClip',
            SELECTED_CLIP,
            { type: 'reverseClip', payload: SELECTED_CLIP },
        ],
        [
            'reverse the Over The Top clip',
            'reverseClip',
            { clipId: 'clip-over-top' },
            { type: 'reverseClip', payload: { clipId: 'clip-over-top' } },
        ],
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
                { name: 'reverseClip', arguments: SELECTED_CLIP },
                { name: 'deleteTime', arguments: { range: { startBar: 5, endBar: 8 } } },
            ],
            'reverse the selected clip and delete bars 5 to 8'
        );

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([
            { type: 'reverseClip', payload: SELECTED_CLIP },
            { type: 'deleteTime', payload: { startBeat: 16, endBeat: 32 } },
        ]);
    });
});
