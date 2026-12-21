import { describe, expect, it } from 'vitest';

import {
    type ProjectContext,
    type ProjectContextClip,
    type ProjectContextTrack,
} from '../../../../models/ProjectContext';
import { readRequestTimePhrases } from '../readRequestTimePhrases';

const drumBeat: ProjectContextClip = {
    id: 'clip-drum-beat',
    name: 'Drum Beat',
    type: 'audio',
    startBeat: 0,
    endBeat: 8,
    gain: 1,
    locked: false,
    noteCount: 0,
};

function track(id: string, name: string, clips: ProjectContextClip[]): ProjectContextTrack {
    return {
        id,
        name,
        kind: 'audio',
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
    sections: [{ id: 'section-finish', name: 'Big Finish', startBeat: 64, endBeat: 96 }],
    markers: [{ id: 'marker-drop', name: 'Bar 9 Drop', beat: 32 }],
    tracks: [track('track-drums', 'Drums', [drumBeat]), track('track-beats', 'Beats', [])],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'arrange',
    playheadPosition: 0,
};

function read(prompt: string) {
    return readRequestTimePhrases(prompt, context).phrases.map(({ kind, text }) => ({ kind, text }));
}

describe('readRequestTimePhrases', () => {
    it.each([
        [
            'In the chorus, delete bars 1 to 4',
            [
                { kind: 'section', text: 'chorus' },
                { kind: 'bar-range', text: 'bars 1 to 4' },
            ],
        ],
        [
            'insert 2 bars at bar 9',
            [
                { kind: 'bar-count', text: '2 bars' },
                { kind: 'bar-position', text: 'bar 9' },
            ],
        ],
        [
            'at bar 3 beat 2',
            [
                { kind: 'bar-position', text: 'bar 3' },
                { kind: 'beat-position', text: 'beat 2' },
            ],
        ],
        ['from beat 2 to beat 4', [{ kind: 'beat-range', text: 'beat 2 to beat 4' }]],
        ['delete bars 1-8', [{ kind: 'bar-range', text: 'bars 1-8' }]],
        ['for 2 seconds', [{ kind: 'clock-time', text: '2 seconds' }]],
        ['for two bars', [{ kind: 'unresolved-time', text: 'two bars' }]],
        ['the second half', [{ kind: 'unresolved-time', text: 'second half' }]],
        ['in the second chorus', [{ kind: 'section', text: 'second chorus' }]],
        ['in the chorus 2', [{ kind: 'section', text: 'chorus 2' }]],
        ['before Big Finish', [{ kind: 'section', text: 'Big Finish' }]],
        ['at Bar 9 Drop', [{ kind: 'section', text: 'Bar 9 Drop' }]],
        ['delete time in the last 4 bars before Big Finish', [{ kind: 'section', text: '4 bars before Big Finish' }]],
        [
            'delete bars 5 to 8 and 12 to 16',
            [
                { kind: 'bar-range', text: 'bars 5 to 8' },
                { kind: 'bar-range', text: '12 to 16' },
            ],
        ],
        [
            'insert 2 bars at bar 9, 12',
            [
                { kind: 'bar-count', text: '2 bars' },
                { kind: 'bar-position', text: 'bar 9' },
                { kind: 'bar-position', text: '12' },
            ],
        ],
        ['for half a bar', [{ kind: 'unresolved-time', text: 'half a bar' }]],
        ['a quarter note later', [{ kind: 'unresolved-time', text: 'quarter note' }]],
        ['before the last Big Finish', [{ kind: 'section', text: 'last Big Finish' }]],
        ['in the 2nd chorus', [{ kind: 'section', text: '2nd chorus' }]],
        ['from the top', [{ kind: 'unresolved-time', text: 'from the top' }]],
        ['delete bars ５ to ８', [{ kind: 'bar-range', text: 'bars ５ to ８' }]],
        ['mute it twice', [{ kind: 'repetition', text: 'twice' }]],
        ['mute it 3 times', [{ kind: 'repetition', text: '3 times' }]],
        ['mute it four times', [{ kind: 'repetition', text: 'four times' }]],
        ['mute it a few times', [{ kind: 'repetition', text: 'a few times' }]],
        ['mute it a couple of times', [{ kind: 'repetition', text: 'a couple of times' }]],
        ['mute it several times', [{ kind: 'repetition', text: 'several times' }]],
        ['mute it multiple times', [{ kind: 'repetition', text: 'multiple times' }]],
        ['mute it many times', [{ kind: 'repetition', text: 'many times' }]],
        ['mute it 2x', [{ kind: 'repetition', text: '2x' }]],
        ['mute it x2', [{ kind: 'repetition', text: 'x2' }]],
        ['mute it repeatedly', [{ kind: 'repetition', text: 'repeatedly' }]],
        ['mute it for the "bar 9"', [{ kind: 'quoted-time', text: '"bar 9"' }]],
        ['mute it at - "bar 9"', [{ kind: 'quoted-time', text: '"bar 9"' }]],
        ['mute it at ("bar 9")', [{ kind: 'quoted-time', text: '"bar 9"' }]],
        ['mute it at a "bar 9"', [{ kind: 'quoted-time', text: '"bar 9"' }]],
        ['mute it at: "bar 9"', [{ kind: 'quoted-time', text: '"bar 9"' }]],
        ['mute it for "2 bars"', [{ kind: 'quoted-time', text: '"2 bars"' }]],
        ['mute it at "bar 9"', [{ kind: 'quoted-time', text: '"bar 9"' }]],
        ['mute it "twice"', [{ kind: 'quoted-time', text: '"twice"' }]],
        ['mute the Drum Beat clip for "2 bars"', [{ kind: 'quoted-time', text: '"2 bars"' }]],
        ['mute it a couple times', [{ kind: 'repetition', text: 'a couple times' }]],
        ['mute it once', [{ kind: 'repetition', text: 'once' }]],
        ['mute it once more', [{ kind: 'repetition', text: 'once' }]],
        ['mute it once now', [{ kind: 'repetition', text: 'once' }]],
        ['mute it once, then solo it', [{ kind: 'repetition', text: 'once' }]],
        ['mute it a handful of times', [{ kind: 'repetition', text: 'a handful of times' }]],
        ['mute it 3 more times', [{ kind: 'repetition', text: '3 more times' }]],
        ['mute it two more times', [{ kind: 'repetition', text: 'two more times' }]],
        ['mute it one more time', [{ kind: 'repetition', text: 'one more time' }]],
        ['mute it one time', [{ kind: 'repetition', text: 'one time' }]],
        ['mute it at about "bar 9"', [{ kind: 'quoted-time', text: '"bar 9"' }]],
        ['mute it at roughly the "bar 9"', [{ kind: 'quoted-time', text: '"bar 9"' }]],
        ['mute it at exactly "13"', [{ kind: 'quoted-time', text: '"13"' }]],
        ['mute it at #"bar 9"', [{ kind: 'quoted-time', text: '"bar 9"' }]],
        ['mute it at "the end"', [{ kind: 'quoted-time', text: '"the end"' }]],
        ['mute it until "Big Finish"', [{ kind: 'quoted-time', text: '"Big Finish"' }]],
        ['mute it from "the playhead"', [{ kind: 'quoted-time', text: '"the playhead"' }]],
    ])('reads "%s"', (prompt, phrases) => {
        expect(read(prompt)).toEqual(phrases);
    });

    it.each([
        ['mute it to "bar 13"', [{ kind: 'quoted-time', text: '"bar 13"' }]],
        ['mute it on a "bar 9"', [{ kind: 'quoted-time', text: '"bar 9"' }]],
        ['mute it in - "2 bars"', [{ kind: 'quoted-time', text: '"2 bars"' }]],
        ['rename it to "Take 2"', []],
        ['mute it once you can', []],
        ["once we're done, mute it", []],
        ['once that is done, mute it', []],
        ['mute it once it is saved', []],
        ['mute it once the take is in', []],
        ["once it's bounced, mute it", []],
        ['rename it to "Intro bar 1"', []],
        ['mute it to "the end"', []],
    ])('reads "%s" with no called command taking a name or label', (prompt, phrases) => {
        const reading = readRequestTimePhrases(prompt, context, { quotedTimeAfterNameIntroducers: true });

        expect(reading.phrases.map(({ kind, text }) => ({ kind, text }))).toEqual(phrases);
    });

    it.each([
        'rename it to the "bar 9"',
        'mute it in - "bar 9"',
        'mute it named ("bar 9")',
        'mute it called the "bar 9"',
        'mute it on a "bar 9"',
    ])('reads no quoted time in "%s", whose preposition introduces a name', (prompt) => {
        expect(read(prompt)).toEqual([]);
    });

    it.each([
        ['at 1:30', ['1:30']],
        ['from 1:30 to 2:00', ['1:30 to 2:00']],
        ['at 1.3.2', ['1.3.2']],
        ['in 3/4', ['3/4']],
        ['after the 3rd', ['3rd']],
        ['from the third', ['third']],
        ['after twelve', ['twelve']],
        ['for the last quarter', ['the last quarter']],
        ['through 16', ['through 16']],
        ['the last 4 of it', ['the last 4']],
        ['at 16 and 20', ['16', '20']],
        ['at ２１', ['２１']],
        ['at ⅓', ['⅓']],
        ['at bar3', ['bar3']],
        ['at one', ['one']],
        ['from the first', ['first']],
        ['until the thirteenth', ['thirteenth']],
        ['at about the twentieth', ['twentieth']],
    ])('reads the unread figures of "%s"', (prompt, figures) => {
        expect(readRequestTimePhrases(prompt, context).figures.map(({ text }) => text)).toEqual(figures);
    });

    it.each([
        'insert 2 bars at bar 9',
        'in the second chorus',
        'at Bar 9 Drop',
        'rename the clip to "Bar 9"',
        'reverse the Drum Beat clip',
        'import the MP3 file',
        'it has a 4x4 feel',
        'mute track one',
        'mute the first track',
        'mute one track',
        'the one with the long tail',
    ])('reads no unread figure in "%s"', (prompt) => {
        expect(readRequestTimePhrases(prompt, context).figures).toEqual([]);
    });

    it.each([
        'reverse the Drum Beat clip',
        'unfreeze the Beats track',
        'drop a linked copy onto the Drums track',
        'rename the clip to "Bar 9"',
        'rename the clip to "Intro bar 1"',
        'mute the track named "2 bars"',
        'mute the track in "Take 2"',
        'mute it for "Take" now',
    ])('reads no time in "%s"', (prompt) => {
        expect(read(prompt)).toEqual([]);
    });
});
