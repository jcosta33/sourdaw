import { type Logger } from '#/infra/logger/types';
import { DEVICE_TYPE_IDS } from '#/utils/nativeDspDeviceTypes';

import { grinderNeuralHydration } from './grinderNeuralHydrationState';
import { hydrateGrinderNeuralModelFromProject } from './hydrateGrinderNeuralModelFromProject';

type AudioDeviceLifecyclePayload = { deviceId: string; deviceType: string };

type GrinderSubscriberEventBus = {
    on(
        event: 'audioDevice.loaded' | 'audioDevice.removed',
        handler: (payload: AudioDeviceLifecyclePayload) => void
    ): () => void;
};

/**
 * Re-apply a Grinder device's imported `.nam` neural model once its live
 * worklet finishes loading, and fence in-flight restores when the device is
 * removed from the project.
 */
export function initGrinderSubscribers(input: {
    eventBus: GrinderSubscriberEventBus;
    logger: Pick<Logger, 'warn'>;
}): () => void {
    const unsubLoaded = input.eventBus.on('audioDevice.loaded', (payload) => {
        if (payload.deviceType !== DEVICE_TYPE_IDS.grinder) {
            return;
        }
        grinderNeuralHydration.clearHydrated(payload.deviceId);
        void hydrateGrinderNeuralModelFromProject({
            deviceId: payload.deviceId,
            logger: input.logger,
            force: true,
            webOnly: true,
        });
    });
    const unsubRemoved = input.eventBus.on('audioDevice.removed', (payload) => {
        if (payload.deviceType !== DEVICE_TYPE_IDS.grinder) {
            return;
        }
        grinderNeuralHydration.invalidateDevice(payload.deviceId);
    });
    return () => {
        unsubLoaded();
        unsubRemoved();
    };
}
