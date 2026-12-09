import {
    readTrackMidiFxParameter,
    TRACK_MIDI_FX_PARAMETERS,
    type TrackMidiFxDevice,
    type TrackMidiFxNote,
    type TrackMidiFxPass,
    type TrackMidiFxProbabilitySelector,
} from './trackMidiFxDevice';

/**
 * The Probability MIDI effect: each note plays with probability `chance` percent (100 keeps every note), a
 * per-note random gate like the chance control of Ableton Live's Random device. The roll is the project's own
 * per-note one (`selectProbability`), keyed by the project probability seed XOR the device's `seed`, the clip,
 * the device, the note and the pass, so playback, an export and a freeze drop the same notes and a later pass
 * of a loop rolls afresh.
 */
export function thinTrackNotesByChance<TNote extends TrackMidiFxNote>(
    device: TrackMidiFxDevice,
    notes: readonly TNote[],
    pass: TrackMidiFxPass,
    selectProbability: TrackMidiFxProbabilitySelector
): TNote[] {
    const chance = readTrackMidiFxParameter(device, 'chance', TRACK_MIDI_FX_PARAMETERS.probability.chance);
    const seed = readTrackMidiFxParameter(device, 'seed', TRACK_MIDI_FX_PARAMETERS.probability.seed);
    return notes.filter((note) =>
        selectProbability({
            projectProbabilitySeed: (pass.projectProbabilitySeed ^ Math.trunc(seed)) >>> 0,
            clipId: `${pass.clipId}:midi-fx:${device.id}`,
            eventId: note.id,
            absoluteOccurrenceIndex: pass.absoluteOccurrenceIndex,
            probabilityPercent: chance,
        })
    );
}
