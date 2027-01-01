import { trackForwardAction } from '../stores/pendingForwardActions';

export function trackPendingForwardCommit<TResult>(promise: Promise<TResult>): Promise<TResult> {
    return trackForwardAction(promise);
}
