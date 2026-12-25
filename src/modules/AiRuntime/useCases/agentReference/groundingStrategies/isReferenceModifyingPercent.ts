import { getPercentUnitEnd } from './getPercentUnitEnd';
import { type PromptNumber } from './levelFigureWords';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';

const REFERENCE_MODIFIER_AFTER_PATTERN = new RegExp(
    String.raw`^\s*(?:wet|dry|mix|filtered|saturated|compressed|distorted)\s+${PROJECT_REFERENCE_MASK_GLYPH}`,
    'iu'
);

/**
 * Whether a non-level percent figure describes a masked project reference (such as
 * "send Drums to the 100% wet Reverb") rather than supplying a non-level target value
 * for the linear control itself (such as "set Vocals volume to 50% wet").
 */
export function isReferenceModifyingPercent(maskedScope: string, number: PromptNumber): boolean {
    const unitEnd = getPercentUnitEnd(maskedScope, number);
    if (unitEnd === null) {
        return false;
    }
    return REFERENCE_MODIFIER_AFTER_PATTERN.test(maskedScope.slice(unitEnd));
}
