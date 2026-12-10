import { liveHostedHoldReleaseState } from './liveHostedHoldReleaseState';

export function setLiveHostedHoldReleaseListener(listener: () => void): () => void {
    liveHostedHoldReleaseState.listener = listener;
    return () => {
        if (liveHostedHoldReleaseState.listener === listener) {
            liveHostedHoldReleaseState.listener = null;
        }
    };
}
