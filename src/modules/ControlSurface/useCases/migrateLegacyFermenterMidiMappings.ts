import { midiLearnStore } from '../stores/midiLearnStore';

import { bindLegacyFermenterMappings } from './midiLearn/bindLegacyFermenterMappings';

/**
 * Bind legacy `fermenterGlobalParam` mappings lacking a `deviceId` to the first
 * Fermenter present in the loaded project after CRDT projection completes.
 */
export function migrateLegacyFermenterMidiMappings(): void {
    const state = midiLearnStore.value;
    if (!state) {
        return;
    }

    const migrated = bindLegacyFermenterMappings(state.mappings);
    if (!migrated.changed) {
        return;
    }

    midiLearnStore.set({ ...state, mappings: [...migrated.mappings] });
}
