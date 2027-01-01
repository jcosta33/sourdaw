import { type AppAction } from '#/utils/handlerContract';

import { type ProjectContext } from '../../models/ProjectContext';
import { formatContextTrackName } from '../plannedActionDescriptions/formatContextTrackName';

/** The device removal in words, or `null` when no track holds the device. */
export function describeExactRemovedDevice(
    action: Extract<AppAction, { type: 'removeDevice' }>,
    context: ProjectContext
): string | null {
    const owner = context.tracks.find((track) => track.devices.some((device) => device.id === action.payload.deviceId));
    const device = owner?.devices.find((candidate) => candidate.id === action.payload.deviceId);
    if (!owner || !device) {
        return null;
    }
    const ownerName = formatContextTrackName(owner.id, context) ?? owner.name;
    return `Remove device "${device.name ?? device.type}" from "${ownerName}"`;
}
