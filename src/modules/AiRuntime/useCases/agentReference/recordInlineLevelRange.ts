import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../models/ProjectContext';

import { findInlineLevelRange } from './groundingStrategies/findInlineLevelRange';
import { findPromptNumbers } from './groundingStrategies/findPromptNumbers';
import { PROJECT_REFERENCE_MASK_GLYPH } from './groundingStrategies/maskProjectReferences';
import { normalizePromptText } from './groundingStrategies/normalizePromptText';
import { type PromptClause } from './groundingStrategies/promptScope';
import { statesLevelQualifier } from './groundingStrategies/statesLevelQualifier';
import { statesLevelRange } from './groundingStrategies/statesLevelRange';
import { refinementCourtesy } from './refinementCourtesy';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;

/** Records a trailing inline range phrase when a `setTrackGain` clause fails level reading because of it. */
function recordInlineLevelRange(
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
 * Records an inline range from a collapsed coordinated list only when its first clause states no
 * figure of its own (so an earlier clause's figure leaves trailing-clause range reporting to `popQualifiedLevelScope`).
 */
function recordCollapsedListInlineRange(
    ranges: string[] | undefined,
    input: {
        actionName: string;
        catalog: GroundingCatalog;
        clause: PromptClause;
        clauses: readonly PromptClause[];
        context: ProjectContext;
        firstClauseIndex: number;
    }
): void {
    const firstClause = input.clauses[input.firstClauseIndex];
    if (firstClause !== undefined && findPromptNumbers(firstClause.masked).length > 0) {
        return;
    }
    recordInlineLevelRange(ranges, input);
}

/**
 * Applies a coordinated list at `clauseIndex`: pushes its scope when entering the list, and opens
 * level continuation on its last clause so a trailing qualifier may pop it and record its range.
 */
function applyCoordinatedListClause<Scope>(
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

function canRecordDroppedCoordinatedListRange(
    ranges: string[] | undefined,
    input: {
        actionName: string;
        cardinality: string | undefined;
        courtesyMember: boolean;
        list: {
            memberIds: string[] | null;
            memberNamedOutsideList: boolean;
            everyOtherClauseNamesAnotherTrack: boolean;
        };
        singleFigure: boolean;
    }
): boolean {
    return (
        ranges !== undefined &&
        input.actionName === 'setTrackGain' &&
        input.cardinality !== 'many' &&
        input.singleFigure &&
        input.list.memberIds !== null &&
        !input.list.memberNamedOutsideList &&
        !input.courtesyMember &&
        !input.list.everyOtherClauseNamesAnotherTrack
    );
}

/**
 * Records a cut-off level range trailing a coordinated track list when the list itself was dropped
 * because the clause after it named no track outside the list ("turn Vocals and Snare down 2 dB, in the chorus").
 */
function recordDroppedCoordinatedListRange(
    ranges: string[] | undefined,
    input: {
        actionName: string;
        cardinality: string | undefined;
        catalog: GroundingCatalog;
        clauses: readonly PromptClause[];
        context: ProjectContext;
        courtesyMember: boolean;
        list: {
            memberIds: string[] | null;
            memberNamedOutsideList: boolean;
            everyOtherClauseNamesAnotherTrack: boolean;
            lastClauseIndex: number;
        };
        singleFigure: boolean;
    }
): void {
    const entry = input.catalog.find((candidate) => candidate.actionType === input.actionName);
    if (ranges === undefined || entry === undefined || !canRecordDroppedCoordinatedListRange(ranges, input)) {
        return;
    }
    for (const clause of input.clauses.slice(input.list.lastClauseIndex + 1)) {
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

/** Records level ranges across single clauses, collapsed coordinated lists, and dropped coordinated lists. */
export const recordLevelRanges = {
    applyCoordinatedClause: applyCoordinatedListClause,
    collapsedInline: recordCollapsedListInlineRange,
    droppedList: recordDroppedCoordinatedListRange,
    inline: recordInlineLevelRange,
} as const;
