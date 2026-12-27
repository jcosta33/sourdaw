import { type MidiNote } from '../models/MidiNote';
import {
    type ArpeggioSettings,
    buildArpeggioStep,
    expandArpeggioPitches,
    listArpeggioStepBeats,
    orderArpeggioCycle,
    pairStepsWithPitches,
} from '../transformers/arpeggioSteps';

/** The notes that arpeggiating `notes` puts in their place; empty when there is nothing to arpeggiate. */
export function projectArpeggio({
    notes,
    seed,
    ...settings
}: ArpeggioSettings & { notes: readonly MidiNote[]; seed?: number }): MidiNote[] {
    const cycle = orderArpeggioCycle(settings.pattern, expandArpeggioPitches(notes, settings.octaves), seed);
    return pairStepsWithPitches(listArpeggioStepBeats(notes, settings.rate), cycle).map(({ beat, pitch }) => ({
        // Globally unique, so repeated runs and other clips never share an id.
        id: `arp-${crypto.randomUUID()}`,
        ...buildArpeggioStep(notes, settings, beat, pitch),
    }));
}
