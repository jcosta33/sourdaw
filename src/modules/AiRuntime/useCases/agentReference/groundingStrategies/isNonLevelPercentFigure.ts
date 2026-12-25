import { getPercentUnitEnd } from './getPercentUnitEnd';
import { type PromptNumber } from './levelFigureWords';

const PAN_SIDE_BEFORE_PATTERN = /\b(?:left|right)\s*$/iu;

const PAN_LEFT_AFTER_PATTERN = /^\s*left\b/iu;

/**
 * Matches a pan-side "right" after the figure only when it closes the clause, is followed by
 * punctuation or a coordinating/sequential conjunction, or introduces an embedded level verb.
 * Adverbial uses ("right now", "right in the middle", "right after I bounce it",
 * "right before exporting", "right off the bat") are excluded.
 */
const PAN_RIGHT_AFTER_PATTERN =
    /^\s*right(?:\s*$|\s*[,;:!?)\]—–-]|\s+(?:and|but|then)\b|\s+(?:after|before|while)\s+(?:lowering|raising|turning\s+(?:up|down)|setting|putting)\b)/iu;

const NON_LEVEL_SUFFIX_PATTERN =
    /^\s*(?:width|wet|dry|mix|feedback|resonance|depth|rate|pan|through|into)\b|^\s*of\s+(?:the\s+)?(?:song|track|clip|mix|beat|bar|arrangement)\b/iu;

/**
 * Whether a percent figure names a pan, effect parameter, or song-position quantity rather than
 * a fader, send, or automation level.
 */
export function isNonLevelPercentFigure(maskedScope: string, number: PromptNumber): boolean {
    const unitEnd = getPercentUnitEnd(maskedScope, number);
    if (unitEnd === null) {
        return false;
    }
    const after = maskedScope.slice(unitEnd);
    return (
        PAN_SIDE_BEFORE_PATTERN.test(maskedScope.slice(0, number.index)) ||
        PAN_LEFT_AFTER_PATTERN.test(after) ||
        PAN_RIGHT_AFTER_PATTERN.test(after) ||
        NON_LEVEL_SUFFIX_PATTERN.test(after)
    );
}
