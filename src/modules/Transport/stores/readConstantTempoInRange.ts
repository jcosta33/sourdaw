import { getConstantTempoInRange, type TempoRange } from '../models/TempoMap';

import { tempoMapStore } from './tempoMapStore';
import { DEFAULT_TEMPO_BPM, transportStore } from './transportStore';

export function readConstantTempoInRange({ fromBeat, toBeat }: TempoRange): number | null {
    return getConstantTempoInRange(
        tempoMapStore.value?.changes ?? [],
        fromBeat,
        toBeat,
        transportStore.value?.tempo ?? DEFAULT_TEMPO_BPM
    );
}
