import { midiLearnStore, sanitizeMidiLearnState } from '../stores/midiLearnStore';

import { bindLegacyFermenterMappings } from './midiLearn/bindLegacyFermenterMappings';

/**
 * Replace the MIDI learn table with a loaded project's. The sanitizer
 * validates here: one malformed mapping degrades to an empty table instead of
 * rejecting the whole project file, and it always disarms `isLearning` so a
 * foreign file cannot capture the next CC.
 */
export function restoreMidiLearnSnapshot(snapshot: unknown): void {
    const sanitized = sanitizeMidiLearnState(snapshot);
    const migrated = bindLegacyFermenterMappings(sanitized.mappings);

    if (migrated.changed) {
        midiLearnStore.set({ ...sanitized, mappings: [...migrated.mappings] });
        return;
    }

    midiLearnStore.set(sanitized);
}
