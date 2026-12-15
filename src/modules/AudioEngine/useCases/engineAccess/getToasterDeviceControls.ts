import { type ToasterDeviceControls } from '../../models/AudioEngineState';

import { readAudioEngine } from './readAudioEngine';

/**
 * Resolve the live Toaster control surface for a loaded device, or `undefined`
 * if no loaded toaster device matches. Encapsulates the strip / device-node
 * traversal inside AudioEngine so foreign modules (Toaster) never touch strip
 * internals to hydrate a device.
 */
export function getToasterDeviceControls(deviceId: string): ToasterDeviceControls | undefined {
    return readAudioEngine().findToasterControls(deviceId);
}
