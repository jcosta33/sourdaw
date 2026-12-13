import { inject } from '#/infra/di/inject';
import { logger } from '#/infra/logger/appLogger';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { AudioEngineToken } from '../engineAccess/audioEngineToken';
import { isNativeProgrammeOutputOwned } from '../livePlayback/isNativeProgrammeOutputOwned';

import { audioDeviceStore } from '../../stores/audioDeviceStore';

type AudioContextWithSinkId = AudioContext & {
    setSinkId?: (deviceId: string) => Promise<void>;
};

let outputDeviceQueue: Promise<void> = Promise.resolve();

export const setOutputDevice = inject({ audioEngine: AudioEngineToken, logger, notifyUser })(
    ({ audioEngine, logger, notifyUser }) =>
        function setOutputDevice(deviceId: string): Promise<void> {
            const request = outputDeviceQueue.then(async () => {
                // #3643 — a selection made while the native engine is the
                // audible carrier cannot be delivered to it, and applying it
                // to the browser sink alone would split one visible selection
                // across two devices. Refuse the change outright: the store
                // keeps naming the output actually in force, and the musician
                // is told why rather than left believing the whole mix moved.
                // Stopping playback releases the strips back to Web Audio,
                // after which the same selection applies.
                if (isNativeProgrammeOutputOwned()) {
                    logger.warn(
                        'Refused an output device change while the native programme holds the system default output'
                    );
                    notifyUser(
                        'Output device cannot change while the native audio engine owns playback — it plays through the ' +
                            'system default output. Stop playback to switch outputs.',
                        'warning'
                    );
                    return;
                }

                const context = audioEngine.context as AudioContextWithSinkId;
                if (typeof context.setSinkId !== 'function') {
                    logger.warn('Failed to set output device: setSinkId is unavailable');
                    notifyUser('Unable to set output device.', 'error');
                    return;
                }

                if (!audioEngine.beginCueOutputSwitch()) {
                    logger.warn('Failed to retire the Cue output before switching devices');
                    notifyUser('Unable to set output device.', 'error');
                    return;
                }
                try {
                    await context.setSinkId(deviceId);
                } catch (error) {
                    logger.warn(`Failed to set output device: ${error}`);
                    notifyUser('Unable to set output device.', 'error');
                    return;
                } finally {
                    audioEngine.endCueOutputSwitch();
                }

                const current = audioDeviceStore.value;
                audioDeviceStore.set({ ...current!, selectedOutputId: deviceId });
            });

            outputDeviceQueue = request.catch(() => undefined);
            return request;
        }
);
