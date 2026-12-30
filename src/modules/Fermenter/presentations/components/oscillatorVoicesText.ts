import { type FermenterPatch } from '../../models/FermenterPatch';
import { effectiveUnisonVoices } from '../../models/FermenterUnisonVoices';

import { engineHasOwnControls } from './engineHasOwnControls';
import { formatCents } from './knobValueText';

/** How many unison voices play and how far apart, or nothing where a note has one. */
export function oscillatorVoicesText(patch: FermenterPatch): string | null {
    if (engineHasOwnControls(patch.oscEngine)) {
        return null;
    }
    const voices = effectiveUnisonVoices(patch.unisonVoices);
    // "1 voice" would read as the number of notes sounding, which the tab row counts.
    return voices === 1 ? null : `${voices} voices, ${formatCents(patch.unisonDetune)}`;
}
