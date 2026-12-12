import { describe, expect, it } from 'vitest';

import {
    type ProjectContext,
    type ProjectContextClip,
    type ProjectContextTrack,
} from '../../../../models/ProjectContext';
import { readStatedTimelineEditRange } from '../readStatedTimelineEditRange';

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

// A 4/4 song of sixteen bars with a Chorus from bar 5, so bar N opens on beat 4 * (N - 1).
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
    sections: [{ id: 'section-chorus', name: 'Chorus', startBeat: 16, endBeat: 48 }],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'arrange',
    playheadPosition: 0,
};

describe('readStatedTimelineEditRange', () => {
    it("reads the one bar a statement states as that bar's beats", () => {
        expect(readStatedTimelineEditRange('remove the time signature change at bar 9', context)).toMatchObject({
            startBeat: 32,
            endBeat: 36,
        });
    });

    it.each([
        ['two bars', 'remove the time signature change at bar 9 and at bar 12'],
        ['a bar and a section', 'remove the time signature change at bar 9 in the Chorus'],
    ])('reads a statement holding %s as no range, never as its first', (_ranges, statement) => {
        expect(readStatedTimelineEditRange(statement, context)).toBeNull();
    });
});
