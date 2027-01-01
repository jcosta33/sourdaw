import { trackForwardAction } from '../stores/pendingForwardActions';

export function trackPendingForwardCommit<T>(promise: Promise<T>): Promise<T> {
    return trackForwardAction(promise);
}
