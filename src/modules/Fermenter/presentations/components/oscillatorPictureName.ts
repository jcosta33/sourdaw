import { engineSelector, oscillatorEngine } from '../../models/FermenterEngineSelector';
import { playsRealOutput, usesWaveShape } from '../../models/FermenterOscillatorShape';
import { ENGINE_NAMES, type FermenterPatch, WARP_MODE_NAMES, WAVEFORM_NAMES } from '../../models/FermenterPatch';
import { appliedWarp } from '../../models/FermenterWarp';

import { formatPercent } from './knobValueText';

type NamedPatch = Pick<FermenterPatch, 'oscEngine' | 'oscWaveform' | 'warpMode' | 'warpAmount'>;

/** What the oscillator picture draws, in one sentence for a screen reader. */
export function oscillatorPictureName(patch: NamedPatch): string {
    const engine = ENGINE_NAMES[oscillatorEngine(patch.oscEngine)] ?? ENGINE_NAMES[0];
    if (playsRealOutput(patch.oscEngine)) {
        return `Recent output, ${engine}`;
    }

    const parts = ['Oscillator shape'];
    if (usesWaveShape(patch.oscEngine)) {
        const waveform = WAVEFORM_NAMES[engineSelector(patch.oscWaveform, 3)] ?? WAVEFORM_NAMES[0];
        parts.push(`${engine} ${waveform.toLowerCase()}`);
    } else {
        parts.push(`${engine}`);
    }

    const warp = appliedWarp(patch.warpMode, patch.warpAmount);
    if (warp) {
        const warpName = WARP_MODE_NAMES[warp.mode] ?? WARP_MODE_NAMES[0];
        parts.push(`${warpName} warp ${formatPercent(warp.amount)}`);
    }

    return parts.join(', ');
}
