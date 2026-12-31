import { getTempoAtBeat, type TempoChange } from '../../models/TempoMap';
import { findTempoMapAddTarget } from '../../models/TempoMapAddTarget';

type TempoMapAddOfferInput = {
    changes: readonly TempoChange[];
    beat: number;
    defaultTempo: number;
};

export function resolveTempoMapAddOffer({ changes, beat, defaultTempo }: TempoMapAddOfferInput): {
    tempo: number;
    curve: TempoChange['curve'];
} {
    const target = findTempoMapAddTarget(changes, beat);
    if (target) {
        return { tempo: target.tempo, curve: target.curve };
    }

    return { tempo: getTempoAtBeat(changes, beat, defaultTempo), curve: 'instant' };
}
