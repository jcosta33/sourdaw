import { describe, expect, it } from 'vitest';

import { type ProjectContext, type ProjectContextTrack } from '../../../models/ProjectContext';
import { readRemedyExampleName } from '../readRemedyExampleName';

function trackOf(name: string, index: number): ProjectContextTrack {
    return {
        id: `track-${index}`,
        name,
        kind: 'audio',
        muted: false,
        soloed: false,
        soloSafe: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        automationMode: 'read',
        clipCount: 0,
        deviceCount: 0,
        clips: [],
        devices: [],
    };
}

/** A project holding the named tracks in order, and one VCA group per `[name, member track index]` pair. */
function projectOf(names: readonly string[], vcas: ReadonlyArray<readonly [string, number]> = []): ProjectContext {
    return {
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
        tracks: names.map(trackOf),
        markers: [],
        sections: [],
        selectedTrackId: null,
        selectedClipId: null,
        selectedClipIds: [],
        activeView: 'mix',
        playheadPosition: 0,
        vcaGroups: vcas.map(([name, member], index) => ({
            id: `vca-${index}`,
            name,
            gain: 1,
            muted: false,
            trackIds: [`track-${member}`],
        })),
    };
}

describe('readRemedyExampleName', () => {
    it('returns the first track name in project order when it qualifies', () => {
        expect(readRemedyExampleName(projectOf(['Keys', 'Bass', 'Drums']))).toBe('Keys');
    });

    it.each([
        ['an empty project', [], [], undefined],
        ['every name is shared', ['Bass', 'Bass', 'Keys', 'Keys'], [], undefined],
        ['the only track name is blank', ['  '], [], undefined],
        ['a name holds a straight double quote', ['Lead "A"', 'Bass'], [], 'Bass'],
        ['a name holds a curly double quote', ['Lead \u201CA\u201D', 'Bass'], [], 'Bass'],
        ['the first name is shared with the next track', ['Bass', 'Bass', 'Keys'], [], 'Keys'],
        ['a VCA group shares the first name', ['Keys', 'Bass'], [['Keys', 1]], 'Bass'],
        ['trailing punctuation ends the name', ['Keys!', 'Bass'], [], 'Bass'],
        ['an ellipsis ends the name', ['Keys...', 'Bass'], [], 'Bass'],
        ['the name is a selection phrase', ['it', 'Bass'], [], 'Bass'],
        ['the name is a two-word selection phrase', ['this track', 'Bass'], [], 'Bass'],
        ['the name is a selected-track phrase', ['Selected Track', 'Bass'], [], 'Bass'],
        ['a track is named after the closer word, so no restatement reads', ['Unchanged', 'Bass'], [], undefined],
        ['the name is a held-state closer phrase', ['As It Was', 'Bass'], [], 'Bass'],
        ['a same-named VCA group holds only that track', ['Keys'], [['Keys', 0]], 'Keys'],
    ] as const)('returns the exact name when %s', (_label, names, vcas, expected) => {
        expect(readRemedyExampleName(projectOf(names, vcas))).toBe(expected);
    });

    it('skips a name that fails the reader and names the first that passes', () => {
        expect(readRemedyExampleName(projectOf(['Keys!', 'it', 'Keys...', 'Bass', 'Drums']))).toBe('Bass');
    });
});
