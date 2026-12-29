import {
    projectCapturedDevicePatch,
    projectCapturedDevicePatchScoped,
} from '../../models/CapturedDevicePatchProjection';
import { type DevicePatchState, type DevicePatchStateFieldScope } from '../../models/DevicePatchState';
import { getTrackState } from '../../repositories/track/getTrackState';
import { updateTrack } from '../../repositories/track/updateTrack';
import { resolveEligibleDeviceWriteTarget } from '../../stores/resolveEligibleDeviceWriteTarget';

type ApplyDevicePatchStateInput = {
    deviceId: string;
    expected: DevicePatchState;
    next: DevicePatchState;
    mode?: 'authored' | 'restore-captured';
    /** Only these `deviceState.data` fields are owned; sibling fields validate and carry independently. */
    deviceStateDataKeys?: DevicePatchStateFieldScope;
};

function projectCapturedState(
    device: Parameters<typeof projectCapturedDevicePatch>[0],
    expected: DevicePatchState,
    next: DevicePatchState,
    options: Pick<ApplyDevicePatchStateInput, 'mode' | 'deviceStateDataKeys'>
) {
    if (options.deviceStateDataKeys === undefined) {
        return projectCapturedDevicePatch(device, expected, next, options.mode);
    }
    return projectCapturedDevicePatchScoped(device, expected, next, {
        deviceStateDataKeys: options.deviceStateDataKeys,
        mode: options.mode,
    });
}

/** Restore mode is reserved for an owner-validated inverse of a captured command. */
export function applyDevicePatchState({
    deviceId,
    expected,
    next,
    mode,
    deviceStateDataKeys,
}: ApplyDevicePatchStateInput): boolean {
    const target = resolveEligibleDeviceWriteTarget(deviceId);
    const state = getTrackState();
    if (target.status !== 'eligible' || !state) {
        return false;
    }
    const owner = state.tracks.find((track) => track.id === target.trackId);
    const device = owner?.devices.find((candidate) => candidate.id === deviceId);
    if (!owner || !device || owner.frozen === true) {
        return false;
    }
    const nextDevice = projectCapturedState(device, expected, next, { mode, deviceStateDataKeys });
    if (!nextDevice) {
        return false;
    }
    // All guards and scalar laws finish before the single projection publication.
    updateTrack(owner.id, (track) => ({
        ...track,
        devices: track.devices.map((candidate) => {
            if (candidate.id !== deviceId) {
                return candidate;
            }
            return nextDevice;
        }),
    }));
    return true;
}
