import { filterModelName, filterTypeTitle, filterUsesType } from '../../models/FermenterFilterType';

import { formatHertz, formatTenth } from './knobValueText';

type NamedFilter = {
    model: number;
    mode: number;
    cutoff: number;
    resonance: number;
    selfOscillating: boolean;
};

/** What the filter picture shows, in one sentence for a screen reader. */
export function filterPictureName({ model, mode, cutoff, resonance, selfOscillating }: NamedFilter): string {
    const parts = ['Filter response', filterModelName(model)];
    if (filterUsesType(model)) {
        parts.push(filterTypeTitle(model, mode));
    }
    parts.push(`cutoff ${formatHertz(cutoff)}`, `resonance ${formatTenth(resonance)}`);
    if (selfOscillating) {
        parts.push('Self-oscillating');
    }
    return parts.join(', ');
}
