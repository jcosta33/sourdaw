import { describe, expect, it } from 'vitest';

import { type ProjectContext } from '../../../models/ProjectContext';
import { bridgeGroundedLlmToolCalls } from '../bridgeGroundedLlmToolCalls';

/** A project with one section, so a section the project names is read beside the section kinds any song has. */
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
    sections: [{ id: 'section-finish', name: 'Big Finish', startBeat: 32, endBeat: 64 }],
    tracks: [
        {
            id: 'master',
            name: 'Master',
            kind: 'master',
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
            sends: [],
        },
    ],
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

describe('whole chord-track commands grounded from their documented prompts', () => {
    it.each([
        ['clear the chord track', 'clearChordTrack', {}, { type: 'clearChordTrack' }],
        ['Clear the chord track', 'clearChordTrack', {}, { type: 'clearChordTrack' }],
        [
            'turn off chord track',
            'toggleChordTrack',
            { enabled: false },
            { type: 'toggleChordTrack', payload: { enabled: false } },
        ],
        [
            'turn on chord track',
            'toggleChordTrack',
            { enabled: true },
            { type: 'toggleChordTrack', payload: { enabled: true } },
        ],
    ])('grounds "%s"', (prompt, name, args, action) => {
        const result = ground(name, args, prompt);

        expect(result.rejections).toEqual([]);
        expect(result.actions).toEqual([action]);
    });

    const OFF = { enabled: false };

    it.each([
        ['Clear the chord track except bars 1 to 8', 'clearChordTrack', {}, 'bars 1 to 8', 'a range of bars'],
        ['clear the chord track in bars 1 to 8', 'clearChordTrack', {}, 'bars 1 to 8', 'a range of bars'],
        ['clear the chord track after bar 8', 'clearChordTrack', {}, 'bar 8', 'a bar position'],
        ['clear the chord track before Big Finish', 'clearChordTrack', {}, 'Big Finish', 'a section or marker'],
        ['turn off chord track in bars 1 to 8', 'toggleChordTrack', OFF, 'bars 1 to 8', 'a range of bars'],
        ['turn off chord track for the chorus only', 'toggleChordTrack', OFF, 'chorus', 'a section or marker'],
        ['clear the chord track after the first bar', 'clearChordTrack', {}, 'bar', 'a time phrase in words'],
        ['turn off chord track for the second half', 'toggleChordTrack', OFF, 'second half', 'a time phrase in words'],
        ['turn off chord track for 30 seconds', 'toggleChordTrack', OFF, '30 seconds', 'a clock time'],
    ])('refuses "%s", which limits a whole-track command in time', (prompt, name, args, phrase, label) => {
        const result = ground(name, args, prompt);

        expect(result.actions).toEqual([]);
        expect(result.rejections).toEqual([
            { index: 0, name, reason: `The request states "${phrase}", ${label}, which this command cannot honour` },
        ]);
    });
});
