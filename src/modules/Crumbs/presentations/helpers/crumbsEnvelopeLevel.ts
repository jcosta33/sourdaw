import type { EnvelopeParams } from '../../models/CrumbsTypes';

/** The engine lets each curve run this far past its target, which is what gives it its shape. */
const TARGET_RATIO = 0.0001;
const CURVE = Math.log((1 + TARGET_RATIO) / TARGET_RATIO);

/** The level of a held voice, 0 to 1, this long after its key went down. */
export function crumbsEnvelopeLevel(envelope: EnvelopeParams, seconds: number): number {
    const { attack, hold, decay, sustain } = envelope;
    if (seconds < attack) {
        const rise = 1 - Math.exp((-CURVE * seconds) / attack);
        return Math.min(1, (1 + TARGET_RATIO) * rise);
    }

    const decaying = seconds - attack - hold;
    if (decaying <= 0) {
        return 1;
    }

    const fall = Math.exp((-CURVE * decaying) / decay);
    return Math.max(sustain, sustain - TARGET_RATIO + (1 - sustain + TARGET_RATIO) * fall);
}
