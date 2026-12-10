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
        ['in the second chorus', [{ kind: 'section', text: 'chorus' }]],
        ['before Big Finish', [{ kind: 'section', text: 'Big Finish' }]],
        ['at Bar 9 Drop', [{ kind: 'section', text: 'Bar 9 Drop' }]],
        ['delete time in the last 4 bars before Big Finish', [{ kind: 'section', text: '4 bars before Big Finish' }]],
    ])('reads "%s"', (prompt, phrases) => {
        expect(read(prompt)).toEqual(phrases);
    });

    it.each([
        'reverse the Drum Beat clip',
        'unfreeze the Beats track',
        'drop a linked copy onto the Drums track',
        'rename the clip to "Bar 9"',
    ])('reads no time in "%s"', (prompt) => {
        expect(read(prompt)).toEqual([]);
    });
});
