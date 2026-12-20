import { describe, expect, it } from 'vitest';

import { getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../../models/ProjectContext';
import { readActionClause } from '../readActionClause';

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
    tracks: [
        {
            id: 'track-drums',
            name: 'Drums',
            kind: 'audio',
            muted: false,
            soloed: false,
            soloSafe: false,
            armed: false,
            gain: 0.8,
            pan: 0,
            automationMode: 'read',
            outputId: 'master',
            clipCount: 1,
            deviceCount: 0,
            clips: [
                {
                    id: 'clip-drum-beat',
                    name: 'Drum Beat',
                    type: 'audio',
                    startBeat: 0,
                    endBeat: 8,
                    gain: 1,
                    locked: false,
                    noteCount: 0,
                },
            ],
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

function readBarCounts(prompt: string): (number | null)[] {
    const text = 'insert time at bar 9';
    const clause = readActionClause({
        prompt,
        actionScope: { text, masked: text, directional: false, matchedIntentPhrase: 'insert time' },
        catalog: getExecutableAppActionGroundingCatalog(),
        context,
    });
    return clause.quantities.filter((quantity) => quantity.unit === 'bar').map((quantity) => quantity.value);
}

describe('readActionClause', () => {
    it('runs on to a value the next clause states for the same command', () => {
        expect(readBarCounts('insert time at bar 9, 2 bars')).toEqual([2]);
    });

    it('stops before a clause naming an object with no command of its own', () => {
        expect(readBarCounts('insert time at bar 9, the Drum Beat clip 2 bars')).toEqual([]);
    });
});
