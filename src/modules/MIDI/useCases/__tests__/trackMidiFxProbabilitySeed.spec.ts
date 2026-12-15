import { describe, expect, it } from 'vitest';

import { applyTrackMidiFx } from '#/utils/trackMidiFx/applyTrackMidiFx';
import { type TrackMidiFxDevice } from '#/utils/trackMidiFx/trackMidiFxDevice';

import { shouldPlayMidiEvent } from '../shouldPlayMidiEvent';

type MidiNote = { id: string; pitch: number; startBeat: number; duration: number; velocity: number };

const NOTES: MidiNote[] = Array.from({ length: 200 }, (_, index) => ({
    id: `n${index}`,
    pitch: 60,
    startBeat: index,
    duration: 0.5,
    velocity: 100,
}));

function probabilityDevice(seed: number): TrackMidiFxDevice {
    return { id: 'fx-probability', type: 'probability', bypassed: false, parameterValues: { chance: 50, seed } };
}

function keptIds(seed: number): string[] {
    return applyTrackMidiFx({
        midiFx: [probabilityDevice(seed)],
        notes: NOTES,
        clip: { id: 'clip-1' },
        projectProbabilitySeed: 7,
        absoluteOccurrenceIndex: 0,
        selectProbability: shouldPlayMidiEvent,
    }).map((note) => note.id);
}

describe('the Probability MIDI effect seed, rolled through the project probability selector', () => {
    it('keeps the same notes for the same seed', () => {
        expect(keptIds(99)).toEqual(keptIds(99));
    });

    it('keeps different notes for different seeds', () => {
        expect(keptIds(99)).not.toEqual(keptIds(100));
    });
});
