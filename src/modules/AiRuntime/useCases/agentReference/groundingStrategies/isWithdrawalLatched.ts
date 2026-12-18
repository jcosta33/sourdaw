import { PERCENT_FIGURE, type WithdrawalLatch } from './latchWithdrawalBeforeUnreadClause';
import { type ActionPromptScope } from './promptScope';

/**
 * Whether the request's calls of the action are withdrawn. A clause that states a level and was read before
 * any scope opened ("put Keys at 30%; set the volume to 45% on Bass and 60% on Drums") withdraws only when a
 * percent scope then opens, since that clause may state a level no call of the list answers; a request with
 * no percent scope, a decibel one above all, is read as before.
 */
export function isWithdrawalLatched(scopes: readonly ActionPromptScope[], latch: WithdrawalLatch): boolean {
    return (
        latch.withdrawn ||
        (latch.unreadPercentLevel === true && scopes.some((scope) => PERCENT_FIGURE.test(scope.masked)))
    );
}
