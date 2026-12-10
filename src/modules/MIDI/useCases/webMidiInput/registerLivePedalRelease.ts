import { setLiveHostedPedalReleaseListener } from '../../repositories/webMidi/setLiveHostedPedalReleaseListener';

import { releaseForwardedLivePedals } from './releaseForwardedLivePedals';

/** Let the input repositories release the pedals when they reset or tear down the input. */
export function registerLivePedalRelease(): () => void {
    return setLiveHostedPedalReleaseListener(releaseForwardedLivePedals);
}
