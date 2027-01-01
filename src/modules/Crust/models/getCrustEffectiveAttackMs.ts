import { type CrustPatch } from './CrustPatch';

const TRUE_PEAK_GROUP_DELAY_SAMPLES = 6;
const MAX_LOOKAHEAD_SAMPLES = 2048;

export function getCrustEffectiveAttackMs(
    attack: number,
    lookahead: number,
    truePeak: boolean,
    sampleRate: number
): number {
    const groupDelay = truePeak ? TRUE_PEAK_GROUP_DELAY_SAMPLES : 0;
    const requestedLookahead = Math.round(Math.min(10, Math.max(0, lookahead)) * 0.001 * sampleRate);
    const lookaheadSamples = Math.min(MAX_LOOKAHEAD_SAMPLES, Math.max(groupDelay, requestedLookahead));
    const requestedAttack = Math.round(Math.min(100, Math.max(0, attack)) * 0.001 * sampleRate);
    const attackSamples = Math.min(requestedAttack, lookaheadSamples - groupDelay);

    return (attackSamples / sampleRate) * 1000;
}

export function getCrustPatchEffectiveAttackMs(patch: CrustPatch, sampleRate?: number): number | undefined {
    if (sampleRate === undefined) {
        return undefined;
    }

    return getCrustEffectiveAttackMs(patch.attack, patch.lookahead, patch.truePeak, sampleRate);
}
