import { useState } from 'react';

import { type BacteriaBand } from '../../models/BacteriaPatch';
import { type BacteriaBandKnobKey } from '../helpers/bacteriaBandKnobs';

type Previews = { owner: string; values: ReadonlyMap<BacteriaBandKnobKey, number> };

/**
 * The band as its knobs read now: the saved values, under whatever a knob is showing ahead of the project.
 * What the knobs showed is dropped when `owner` changes.
 */
export function useShownBand(band: BacteriaBand, owner: string) {
    const [held, setHeld] = useState<Previews>(() => ({ owner, values: new Map() }));
    if (held.owner !== owner) {
        setHeld({ owner, values: new Map() });
    }

    const showPreview = (key: BacteriaBandKnobKey, value: number | undefined): void => {
        setHeld((current) => {
            if (value === undefined && !current.values.has(key)) {
                return current;
            }
            const values = new Map(current.values);
            if (value === undefined) {
                values.delete(key);
            } else {
                values.set(key, value);
            }
            return { owner: current.owner, values };
        });
    };

    let shownBand = band;
    for (const [key, value] of held.values) {
        if (held.owner === owner) {
            shownBand = { ...shownBand, [key]: value };
        }
    }

    return { shownBand, showPreview };
}
