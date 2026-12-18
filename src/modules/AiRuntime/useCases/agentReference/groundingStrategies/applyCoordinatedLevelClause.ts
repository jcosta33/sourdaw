import { type ProjectContext } from '../../../models/ProjectContext';
import { recordLevelRanges } from '../recordInlineLevelRange';

import { latchWithdrawalBeforeUnreadClause, type WithdrawalLatch } from './latchWithdrawalBeforeUnreadClause';
import { type ActionPromptScope } from './promptScope';
import { type PromptClauseSpan } from './splitAttachedSourceClauses';

/** A scope read from one span of the prompt. */
type ClauseScope = ActionPromptScope & { end: number; start: number };

/**
 * Applies one clause of a coordinated level list. A list that grounds nothing (`scope` null) opens no
 * scope, yet it still states a level no call answers, so it latches a withdrawal like any unread clause.
 */
export function applyCoordinatedLevelClause(
    scopes: ClauseScope[],
    input: {
        actionName: string;
        clause: PromptClauseSpan;
        clauseIndex: number;
        context: ProjectContext;
        continuesScope: boolean;
        coordinatedList: { firstClauseIndex: number; lastClauseIndex: number; scope: ClauseScope | null };
        latch: WithdrawalLatch;
        decibelLevelForms: readonly string[];
    }
): boolean {
    const { coordinatedList, clauseIndex, decibelLevelForms } = input;
    if (coordinatedList.scope === null) {
        latchWithdrawalBeforeUnreadClause(scopes, {
            actionName: input.actionName,
            clause: input.clause,
            continuesScope: input.continuesScope,
            latch: input.latch,
            otherActionName: undefined,
            context: input.context,
        });
    }
    return recordLevelRanges.applyCoordinatedClause(scopes, coordinatedList, clauseIndex, decibelLevelForms);
}
