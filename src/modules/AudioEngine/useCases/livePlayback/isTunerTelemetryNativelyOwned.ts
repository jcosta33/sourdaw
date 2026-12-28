/**
 * Whether the native engine — not the Web Audio twin — is the analyser whose
 * Tuner reading the panel should show for this device.
 *
 * The carrier and chain-membership rule is the one every native telemetry
 * publisher shares; {@link isNativeDeviceTelemetryOwned} states it once and
 * this name keeps the Tuner's existing callers reading the same answer.
 */

import { isNativeDeviceTelemetryOwned } from './isNativeDeviceTelemetryOwned';

export function isTunerTelemetryNativelyOwned(deviceId: string): boolean {
    return isNativeDeviceTelemetryOwned(deviceId);
}
