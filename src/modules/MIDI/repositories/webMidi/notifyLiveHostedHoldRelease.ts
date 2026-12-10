import { liveHostedHoldReleaseState } from './liveHostedHoldReleaseState';

/** Input no longer reaches the hosted devices it was forwarded to: let the registered listener release them. */
export function notifyLiveHostedHoldRelease(): void {
    liveHostedHoldReleaseState.listener?.();
}
