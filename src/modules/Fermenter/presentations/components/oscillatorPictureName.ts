import { engineSelector } from '../../models/FermenterEngineSelector';
import { playsRealOutput, usesWaveShape } from '../../models/FermenterOscillatorShape';
import { ENGINE_NAMES, type FermenterPatch, WARP_MODE_NAMES, WAVEFORM_NAMES } from '../../models/FermenterPatch';

import { formatPercent } from './knobValueText';

/** The engine leaves the warp off at this amount and below. */
const WARP_WITHOUT_EFFECT = 0.001;

type NamedPatch = Pick<FermenterPatch, 'oscEngine' | 'oscWaveform' | 'warpMode' | 'warpAmount'>;

/** What the oscillator picture draws, in one sentence for a screen reader. */
export function oscillatorPictureName(patch: NamedPatch): string {
    const engine = ENGINE_NAMES[engineSelector(patch.oscEngine, 6)];
    if (playsRealOutput(patch.oscEngine)) {
        return `Recent output, ${engine}`;
    }

    const parts = ['Oscillator shape'];
    if (usesWaveShape(patch.oscEngine)) {
        parts.push(`${engine} ${WAVEFORM_NAMES[engineSelector(patch.oscWaveform, 3)]?.toLowerCase()}`);
    } else {
        parts.push(`${engine}`);
    }

    const warpMode = engineSelector(patch.warpMode, 6);
    if (warpMode > 0 && patch.warpAmount > WARP_WITHOUT_EFFECT) {
        parts.push(`${WARP_MODE_NAMES[warpMode]} warp ${formatPercent(Math.min(1, patch.warpAmount))}`);
    }

    return parts.join(', ');
}
