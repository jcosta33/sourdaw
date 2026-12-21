import { blankQuotedLabels } from './blankQuotedLabels';

type SectionRange = {
    endBeat: number;
    endIndex: number;
    startBeat: number;
    startIndex: number;
};

const BEAT_NUMBER = String.raw`([+-]?(?:\d+(?:\.\d+)?|\.\d+))`;

/** One "from beat N to|through beat M" range, the single form a section request states its beats in. */
const SECTION_RANGE_PATTERN = new RegExp(
    String.raw`\bfrom\s+beat\s+${BEAT_NUMBER}\s+(?:to|through)\s+beat\s+${BEAT_NUMBER}\b`,
    'giu'
);

/**
 * The one beat range a section request states, read outside quoted labels; null when the text states
 * none, states several, or states one that is not a forward range from a non-negative beat.
 */
export function readSectionRange(text: string): SectionRange | null {
    const matches = [...blankQuotedLabels(text).matchAll(SECTION_RANGE_PATTERN)];
    const match = matches.at(0);
    if (!match || matches.length !== 1) {
        return null;
    }
    const startBeat = Number(match[1]);
    const endBeat = Number(match[2]);
    if (!Number.isFinite(startBeat) || !Number.isFinite(endBeat) || startBeat < 0 || endBeat <= startBeat) {
        return null;
    }
    return {
        startBeat,
        endBeat,
        startIndex: match.index,
        endIndex: match.index + match[0].length,
    };
}
