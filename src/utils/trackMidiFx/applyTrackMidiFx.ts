import { arpeggiateTrackNotes } from './arpeggiateTrackNotes';
import { scaleTrackNoteVelocities } from './scaleTrackNoteVelocities';
import { thinTrackNotesByChance } from './thinTrackNotesByChance';
import {
    type TrackMidiFxDevice,
    type TrackMidiFxNote,
    type TrackMidiFxPass,
    type TrackMidiFxProbabilitySelector,
} from './trackMidiFxDevice';

type ApplyTrackMidiFxInput<TNote extends TrackMidiFxNote> = {
    /** The track's `midiFx` in chain order; a track that carries none runs nothing. */
    midiFx: readonly TrackMidiFxDevice[] | undefined;
    /** One pass of a clip's notes, in the clip's own beats. */
    notes: readonly TNote[];
    clip: { id: string; midiTakeSource?: { sourceClipId: string } };
    projectProbabilitySeed: number;
    absoluteOccurrenceIndex: number;
    selectProbability: TrackMidiFxProbabilitySelector;
};

function applyDevice<TNote extends TrackMidiFxNote>(
    device: TrackMidiFxDevice,
    notes: readonly TNote[],
    pass: TrackMidiFxPass,
    selectProbability: TrackMidiFxProbabilitySelector
): readonly TNote[] {
    if (device.type === 'arp') {
        return arpeggiateTrackNotes(device, notes, pass);
    }
    if (device.type === 'velocity') {
        return scaleTrackNoteVelocities(device, notes);
    }
    return thinTrackNotesByChance(device, notes, pass, selectProbability);
}

/**
 * Runs a track's MIDI FX over one pass of a clip's notes, in chain order, skipping bypassed devices. This is
 * the one law both routes read: live scheduling, and the export, freeze and bounce projection. A chain with
 * nothing to run hands the notes back untouched. A frozen take keeps its original clip identity for seeded effects.
 */
export function applyTrackMidiFx<TNote extends TrackMidiFxNote>({
    midiFx,
    notes,
    clip,
    projectProbabilitySeed,
    absoluteOccurrenceIndex,
    selectProbability,
}: ApplyTrackMidiFxInput<TNote>): readonly TNote[] {
    if (!midiFx) {
        return notes;
    }
    const pass = {
        projectProbabilitySeed,
        clipId: clip.midiTakeSource?.sourceClipId ?? clip.id,
        absoluteOccurrenceIndex,
    };
    return midiFx
        .filter((device) => !device.bypassed)
        .reduce((current, device) => applyDevice(device, current, pass, selectProbability), notes);
}
