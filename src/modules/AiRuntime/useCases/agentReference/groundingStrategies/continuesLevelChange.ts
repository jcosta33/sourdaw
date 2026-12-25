import { type ProjectContext } from '../../../models/ProjectContext';

import { getNamedReferenceSpans } from './getNamedReferenceSpans';
import { getStatedDecibelLevelForms } from './getStatedDecibelLevelForms';
import { DECIBEL_LEVEL_CONTINUATION_TAIL_SOURCE, isLevelContinuationClause } from './isLevelContinuationClause';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { maskNonMasterReferences } from './namesLevelOutsideActionFader';
import { PERCENT_FIGURE_SOURCE } from './percentFigureSource';
import { type ActionPromptScope, type PromptClause } from './promptScope';

const PERCENT_FIGURE = new RegExp(PERCENT_FIGURE_SOURCE, 'u');
const PERCENT_LEVEL_CONTINUATION_TAIL_SOURCE = String.raw`(?:at|to)\s+${PERCENT_FIGURE_SOURCE}`;

const TRACK_PERCENT_CONTINUATION_PATTERN = new RegExp(
    String.raw`^(\s*(?:(?:the|a|an)\s+)?)(${PROJECT_REFERENCE_MASK_GLYPH}+)\s+${PERCENT_LEVEL_CONTINUATION_TAIL_SOURCE}\s*$`,
    'iu'
);

const MASTER_DECIBEL_CONTINUATION_PATTERN = new RegExp(
    String.raw`^\s*(?:the\s+)?master\s+${DECIBEL_LEVEL_CONTINUATION_TAIL_SOURCE}\s*$`,
    'iu'
);

const MASTER_PERCENT_CONTINUATION_PATTERN = new RegExp(
    String.raw`^\s*(?:the\s+)?master\s+${PERCENT_LEVEL_CONTINUATION_TAIL_SOURCE}\s*$`,
    'iu'
);

/**
 * Whether the clause continues a level the scope before it states in percent onto another track:
 * "Drums to 60%" after "set Vocals volume to 75%". The reference must be a track's whole name, so a
 * device's level ("Reverb to 30%") is never read as another track's fader.
 */
function isPercentLevelContinuationClause(
    clause: PromptClause,
    previousScope: Pick<ActionPromptScope, 'masked'> | undefined,
    context: ProjectContext
): boolean {
    if (previousScope === undefined || !PERCENT_FIGURE.test(previousScope.masked)) {
        return false;
    }
    const continuation = TRACK_PERCENT_CONTINUATION_PATTERN.exec(clause.masked);
    const [, lead, reference] = continuation ?? [];
    if (continuation === null || lead === undefined || reference === undefined) {
        return false;
    }
    const start = continuation.index + lead.length;
    const end = start + reference.length;
    return getNamedReferenceSpans(clause.text, context.tracks).some((span) => span.start === start && span.end === end);
}

/**
 * Whether the clause continues a level change onto the master fader itself: "and the master to -3 dB"
 * or "and the master to 60%" after a percent lead, ignoring longer non-master names ("Master Vox").
 */
function isMasterLevelContinuationClause(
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

/** Whether the clause continues the level change before it in decibels or in percent onto a track or the master. */
export function continuesLevelChange(
    clause: PromptClause,
    decibelLevelForms: readonly ('absolute-decibel' | 'relative-decibel')[],
    previousScope: Pick<ActionPromptScope, 'masked'> | undefined,
    context: ProjectContext
): boolean {
    return (
        isLevelContinuationClause(clause.masked, decibelLevelForms) ||
        isPercentLevelContinuationClause(clause, previousScope, context) ||
        isMasterLevelContinuationClause(clause, decibelLevelForms, previousScope, context)
    );
}
