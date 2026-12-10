import { liveHostedPedalReleaseState } from './liveHostedPedalReleaseState';

export function setLiveHostedPedalReleaseListener(listener: () => void): () => void {
    liveHostedPedalReleaseState.listener = listener;
    return () => {
        if (liveHostedPedalReleaseState.listener === listener) {
            liveHostedPedalReleaseState.listener = null;
        }
    };
}
