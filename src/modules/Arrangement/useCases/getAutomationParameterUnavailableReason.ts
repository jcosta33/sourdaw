import { getDeviceAutomationUnavailableReason } from './getDeviceAutomationUnavailableReason';
import { getTrackById } from './getTrackById';

/** Reason for an unavailable target on a live track, using the same owner lookup as range admission. */
export function getAutomationParameterUnavailableReason({
    trackId,
    parameterTargetId,
}: {
    trackId: string;
    parameterTargetId: string;
}): string | null {
    const track = getTrackById(trackId);
    return track ? (getDeviceAutomationUnavailableReason(parameterTargetId, track.devices) ?? null) : null;
}
