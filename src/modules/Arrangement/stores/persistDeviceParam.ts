import { clampDeviceParameterValue } from '../models/DeviceParameterLaw';

import { resolveEligibleDeviceWriteTarget } from './resolveEligibleDeviceWriteTarget';
import { type Track, trackStore } from './trackStore';

/** Persists one scalar after the Arrangement owner operation or a remaining legacy caller reaches this boundary. */
export function persistDeviceParam(deviceId: string, paramId: string, value: number): void {
    if (!Number.isFinite(value)) {
        return;
    }

    const target = resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return;
    }

    const state = trackStore.value;
    if (!state) {
        return;
    }

    trackStore.set({
        ...state,
        tracks: state.tracks.map((track: Track) => {
            if (track.id !== target.trackId) {
                return track;
            }

            const devices = track.devices.map((device) => {
                if (device.id !== target.deviceId) {
                    return device;
                }

                // Clamped here, at the write, for the same reason
                // `setDeviceParameter` clamps: the descriptor's declared range
                // is only a contract if something holds a write to it. All
                // scalar bridge paths must respect the same limit.
                return {
                    ...device,
                    parameterValues: {
                        ...device.parameterValues,
                        [paramId]: clampDeviceParameterValue({ deviceType: device.type, paramId, value }),
                    },
                };
            });

            return { ...track, devices };
        }),
    });
}
