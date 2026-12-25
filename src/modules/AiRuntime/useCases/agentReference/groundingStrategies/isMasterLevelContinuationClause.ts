import { type ProjectContext } from '../../../models/ProjectContext';

import { PERCENT_LEVEL_CONTINUATION_TAIL_SOURCE } from './continuesLevelChange';
import { getStatedDecibelLevelForms } from './getStatedDecibelLevelForms';
import { DECIBEL_LEVEL_CONTINUATION_TAIL_SOURCE } from './isLevelContinuationClause';
import { maskNonMasterReferences } from './maskNonMasterReferences';
import { PERCENT_FIGURE_SOURCE } from './percentFigureSource';
import { type ActionPromptScope, type PromptClause } from './promptScope';

const PERCENT_FIGURE = new RegExp(PERCENT_FIGURE_SOURCE, 'u');

const MASTER_DECIBEL_CONTINUATION_PATTERN = new RegExp(
    String.raw`^\s*(?:the\s+)?master\s+${DECIBEL_LEVEL_CONTINUATION_TAIL_SOURCE}\s*$`,
    'iu'
);

const MASTER_PERCENT_CONTINUATION_PATTERN = new RegExp(
    String.raw`^\s*(?:the\s+)?master\s+${PERCENT_LEVEL_CONTINUATION_TAIL_SOURCE}\s*$`,
    'iu'
);

/**
 * Whether the clause continues a level change onto the master fader itself: "and the master to -3 dB"
 * or "and the master to 60%" after a percent lead, ignoring longer non-master names ("Master Keys").
 */
export function isMasterLevelContinuationClause(
    clause: PromptClause,
    decibelLevelForms: readonly ('absolute-decibel' | 'relative-decibel')[],
    previousScope: Pick<ActionPromptScope, 'masked'> | undefined,
    context: ProjectContext
): boolean {
    const otherMasked = maskNonMasterReferences(clause.text, context);
    if (MASTER_DECIBEL_CONTINUATION_PATTERN.test(otherMasked)) {
        const statedLevelForms = getStatedDecibelLevelForms(otherMasked);
        return decibelLevelForms.some((form) => statedLevelForms.has(form));
    }
    return (
        previousScope !== undefined &&
        PERCENT_FIGURE.test(previousScope.masked) &&
        MASTER_PERCENT_CONTINUATION_PATTERN.test(otherMasked)
    );
}
