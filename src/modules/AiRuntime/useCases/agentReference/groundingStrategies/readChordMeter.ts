import { timeSignatureMapStore, transportStore } from '#/modules/Transport/stores';

import { type ProjectContext } from '../../../models/ProjectContext';

export type ChordMeter = {
    numerator: number;
    denominator: number;
    changes: readonly { beat: number; numerator: number; denominator: number }[];
};

/** The project's meter, or null while the transport does not hold the context's time signature. */
export function readChordMeter(context: ProjectContext): ChordMeter | null {
    const transport = transportStore.value;
    const [numerator, denominator] = context.timeSignature;
    if (
        !transport ||
        transport.timeSignatureNumerator !== numerator ||
        transport.timeSignatureDenominator !== denominator
    ) {
        return null;
    }
    return { numerator, denominator, changes: timeSignatureMapStore.value?.changes ?? [] };
}
