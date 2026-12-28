import { type MidiLearnSnapshot } from './isCapturedByMidiLearn';

/** Whether a learned mapping owns the controller, matching what `applyMidiMappings` dispatches to. */
export function isOwnedByMidiMapping(learnState: MidiLearnSnapshot, channel: number, cc: number): boolean {
    return learnState?.mappings.some((mapping) => mapping.channel === channel && mapping.cc === cc) === true;
}
