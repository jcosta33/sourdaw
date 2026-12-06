import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../models/ProjectContext';

import { findInlineLevelRange } from './groundingStrategies/findInlineLevelRange';
import { PROJECT_REFERENCE_MASK_GLYPH } from './groundingStrategies/maskProjectReferences';
import { normalizePromptText } from './groundingStrategies/normalizePromptText';
import { type PromptClause } from './groundingStrategies/promptScope';
import { statesLevelQualifier } from './groundingStrategies/statesLevelQualifier';
import { statesLevelRange } from './groundingStrategies/statesLevelRange';
import { refinementCourtesy } from './refinementCourtesy';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;

/** Records a trailing inline range phrase when a `setTrackGain` clause fails level reading because of it. */
export function recordInlineLevelRange(
    ranges: string[] | undefined,
    input: {
        actionName: string;
        catalog: GroundingCatalog;
        clause: PromptClause;
        context: ProjectContext;
    }
): void {
    if (ranges === undefined) {
        return;
    }
    const inlineRange = findInlineLevelRange({
        actionName: input.actionName,
        clause: input.clause,
        context: input.context,
        entry: input.catalog.find((candidate) => candidate.actionType === input.actionName),
    });
    if (inlineRange !== null && !ranges.includes(inlineRange)) {
        ranges.push(inlineRange);
    }
}

/**
 * Applies a coordinated list at `clauseIndex`: pushes its scope when entering the list, and opens
 * level continuation on its last clause so a trailing qualifier may pop it and record its range.
 */
export function applyCoordinatedListClause<Scope>(
    scopes: Scope[],
    coordinatedList: { firstClauseIndex: number; lastClauseIndex: number; scope: Scope | null },
    clauseIndex: number,
    decibelLevelForms: readonly unknown[]
): boolean {
    if (clauseIndex === coordinatedList.firstClauseIndex && coordinatedList.scope !== null) {
        scopes.push(coordinatedList.scope);
    }
    return (
        clauseIndex === coordinatedList.lastClauseIndex &&
        coordinatedList.scope !== null &&
        decibelLevelForms.length > 0
    );
}

/**
 * Records a cut-off level range trailing a coordinated track list when the list itself was dropped
 * because the clause after it named no track outside the list ("turn Vocals and Snare down 2 dB, in the chorus").
 */
export function recordDroppedCoordinatedListRange(
    ranges: string[] | undefined,
    input: {
        actionName: string;
        catalog: GroundingCatalog;
        clauses: readonly PromptClause[];
        context: ProjectContext;
        eligible: boolean;
        lastClauseIndex: number;
    }
): void {
    if (ranges === undefined || !input.eligible || input.actionName !== 'setTrackGain') {
        return;
    }
    const entry = input.catalog.find((candidate) => candidate.actionType === input.actionName);
    if (entry === undefined) {
        return;
    }
    for (const clause of input.clauses.slice(input.lastClauseIndex + 1)) {
        if (
            !clause.masked.includes(PROJECT_REFERENCE_MASK_GLYPH) &&
            refinementCourtesy.strict.has(normalizePromptText(clause.masked))
        ) {
            continue;
        }
        if (
            statesLevelQualifier({ clause, context: input.context, entry }) &&
            statesLevelRange({ clause, context: input.context, entry })
        ) {
            const trimmed = clause.text.trim();
            if (!ranges.includes(trimmed)) {
                ranges.push(trimmed);
            }
        }
        break;
    }
}
