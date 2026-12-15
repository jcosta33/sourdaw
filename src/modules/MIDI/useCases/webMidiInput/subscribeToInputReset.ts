import { inject } from '#/infra/di/inject';
import { releaseNativeLiveHolds } from '#/modules/AudioEngine/useCases';

import { setInputResetListener } from '../../repositories/webMidi/setInputResetListener';

import { releaseLiveHoldsReportingFailure } from './releaseLiveHoldsReportingFailure';
import { webMidiSubscriptionState } from './webMidiSubscriptionState';

/**
 * Release what the player holds on the hosted instrument when the live input
 * is reset (an unplug, a port change, a teardown): the device that held it is
 * gone, so no lift will come.
 */
export const subscribeToInputReset = inject({ releaseNativeLiveHolds })(
    (deps) =>
        function subscribeToInputReset(): void {
            if (webMidiSubscriptionState.disposeInputResetListener) {
                return;
            }
            webMidiSubscriptionState.disposeInputResetListener = setInputResetListener(() => {
                void releaseLiveHoldsReportingFailure(deps, {});
            });
        }
);
