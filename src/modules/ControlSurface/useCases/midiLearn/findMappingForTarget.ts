import { type LearningTarget, type MidiMapping } from '../../stores/midiLearnStore';

import { findMappingsForTarget } from './findMappingsForTarget';

export function findMappingForTarget(target: LearningTarget): MidiMapping | undefined {
    return findMappingsForTarget(target)[0];
}
