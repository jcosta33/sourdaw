import { LEVEL_ACTION_NAME, PERCENT_FIGURE } from './latchWithdrawalBeforeUnreadClause';
import { type ActionPromptScope } from './promptScope';

/**
 * Whether the scope is a fader-level scope stating a percent figure. Only such a scope has its levels held to
 * its slots: a decibel scope and every other action, a pan above all, is read as it always was.
 */
export function statesPercentLevel(scope: ActionPromptScope, actionName: string): boolean {
    return actionName === LEVEL_ACTION_NAME && PERCENT_FIGURE.test(scope.masked);
}
