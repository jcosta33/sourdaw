import { liveHostedPedalReleaseState } from './liveHostedPedalReleaseState';

/** Input no longer reaches the hosted devices it was forwarded to: let the registered listener release them. */
export function notifyLiveHostedPedalRelease(): void {
    liveHostedPedalReleaseState.listener?.();
}
