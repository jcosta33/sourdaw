import { type PadState, type ToasterKit } from '../models/ToasterKit';

import { resolveToasterPadVoice } from './resolveToasterPadVoice';
import { CLOSED_FM_HIT_MAX } from './toasterPadDecayBounds';

export function getToasterPadDecayRange(kit: ToasterKit, pad: PadState): { min: number; max: number } {
    const voice = resolveToasterPadVoice(kit, pad);
    if (voice.fmHat && voice.open === false) {
        return { min: 0, max: CLOSED_FM_HIT_MAX };
    }
    if (voice.fmHat && voice.open === true) {
        return { min: (0.25 - 0.01) / 0.79, max: 1 };
    }
    return { min: 0, max: 1 };
}
