import { clampDeviceParameterValue } from '../../../models/DeviceParameterLaw';
import { type LinkedParameterPlan, planLinkedParameterWrites } from '../../../models/LinkedParameterWrites';
import { getTrackState } from '../../../repositories/track/getTrackState';

/**
 * What a placed device's other parameters hold while `paramId` is moved to
 * `value`, for a surface that previews a gesture without writing the project.
 */
export function planStoredLinkedParameterWrites(
    deviceId: string,
    paramId: string,
    value: number,
    { transient }: Readonly<{ transient?: boolean }> = {}
): LinkedParameterPlan {
    const device = getTrackState()
        ?.tracks.flatMap((track) => track.devices)
        .find((candidate) => candidate.id === deviceId);
    if (!device) {
        return { writes: [], changesProject: false };
    }
    return planLinkedParameterWrites({
        device,
        paramId,
        value: clampDeviceParameterValue({ deviceType: device.type, paramId, value }),
        transient,
    });
}
