import { getStatedDecibelLevelForms } from './getStatedDecibelLevelForms';
import { MASKED_REFERENCE_PATTERN } from './maskProjectReferences';

/** Connector and decibel figure ending a level continuation clause: "to -9 dB", "down 3 dB". */
export const DECIBEL_LEVEL_CONTINUATION_TAIL_SOURCE = String.raw`(?:at|to|by|up|down)\s+[+-]?(?:\d+(?:\.\d+)?|\.\d+)\s*d\s?b`;

/** One masked reference and its decibel figure: "the Snare at -9 dB", or "Riff to -3 dB" for a four-character clip. */
const LEVEL_CONTINUATION_PATTERN = new RegExp(
    String.raw`^\s*(?:(?:the|a|an)\s+)?(?:${MASKED_REFERENCE_PATTERN.source})\s+${DECIBEL_LEVEL_CONTINUATION_TAIL_SOURCE}\s*$`,
    'iu'
);

/**
 * A clause that only adds one more reference and its decibel figure to the level change before it:
 * "and the Snare at -9 dB". The figure's connector states its form, and the action must declare it.
 */
export function isLevelContinuationClause(
    maskedClause: string,
    decibelLevelForms: readonly ('absolute-decibel' | 'relative-decibel')[]
): boolean {
    if (!LEVEL_CONTINUATION_PATTERN.test(maskedClause)) {
        return false;
    }
    const statedLevelForms = getStatedDecibelLevelForms(maskedClause);
    return decibelLevelForms.some((form) => statedLevelForms.has(form));
}
