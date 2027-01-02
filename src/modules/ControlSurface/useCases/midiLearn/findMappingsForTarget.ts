import { midiLearnStore, type LearningTarget, type MidiMapping } from '../../stores/midiLearnStore';

export function findMappingsForTarget(target: LearningTarget): MidiMapping[] {
    const state = midiLearnStore.value;
    if (!state) {
        return [];
    }

    return state.mappings.filter(
        (mapping) =>
            mapping.targetType === target.targetType &&
            mapping.trackId === target.trackId &&
            mapping.deviceId === target.deviceId &&
            mapping.paramId === target.paramId
    );
}
