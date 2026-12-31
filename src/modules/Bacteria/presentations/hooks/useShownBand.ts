import { useState } from 'react';

import { type BacteriaBand } from '../../models/BacteriaPatch';
import { type BacteriaBandKnobKey } from '../helpers/bacteriaBandKnobs';

type Previews = { owner: string; values: Partial<Record<BacteriaBandKnobKey, number>> };

/**
 * The band as its knobs read now: the saved values, under whatever a knob is showing ahead of the project.
 * What the knobs showed is dropped when `owner` changes.
 */
export function useShownBand(band: BacteriaBand, owner: string) {
    const [held, setHeld] = useState<Previews>({ owner, values: {} });
    if (held.owner !== owner) {
        setHeld({ owner, values: {} });
    }

    const showPreview = (key: BacteriaBandKnobKey, value: number | undefined): void => {
        setHeld((current) => ({ ...current, values: { ...current.values, [key]: value } }));
    };

    let shownBand = band;
    for (const [key, value] of Object.entries(held.values)) {
        if (held.owner === owner && value !== undefined) {
            shownBand = { ...shownBand, [key]: value };
        }
    }

    return { shownBand, showPreview };
}
