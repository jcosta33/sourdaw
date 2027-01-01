import { logger } from '#/infra/logger/appLogger';
import { getAllTracks, getPluginById } from '#/modules/Arrangement/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { committedProject } from '../../projectPersistence/helpers/committedProjectAuthority';

import type { Track } from '#/modules/Arrangement/stores';
import type { waitForDevices } from '#/modules/AudioEngine/useCases';

const NAMED_DEVICE_LIMIT = 3;

const nameList = new Intl.ListFormat('en-GB', { style: 'long', type: 'conjunction' });

/** The words a musician can find a device by: its name and its track's. */
function describeDevice(tracks: Track[], deviceId: string): string | undefined {
    const track = tracks.find((candidate) => candidate.devices.some((device) => device.id === deviceId));
    const device = track?.devices.find((candidate) => candidate.id === deviceId);
    if (!track || !device) {
        return undefined;
    }
    // A device named after its track, or after its type's id, does not say what it is.
    let { name } = device;
    if (name === track.name || name === device.type) {
        name = getPluginById(device.type)?.name ?? name;
    }
    return `${name} on “${track.name}”`;
}

/** The failed devices as one phrase. A device with no description is still counted. */
function summarizeDevices(descriptions: string[], total: number): string {
    if (total === 1) {
        return descriptions[0] ?? '1 device';
    }
    if (descriptions.length === 0) {
        return `${total} devices`;
    }
    const listed = descriptions.slice(0, NAMED_DEVICE_LIMIT);
    const unlisted = total - listed.length;
    if (unlisted > 0) {
        listed.push(`${unlisted} more`);
    }
    return `${total} devices: ${nameList.format(listed)}`;
}

export function reportDeviceReadiness(
    result: Awaited<ReturnType<typeof waitForDevices>>,
    committedGeneration: number
): void {
    // Key on the committed project, not on transition bookkeeping: a
    // replacement that prepares, activates, or aborts before its authority
    // switch leaves the same project and graph open, so the template's cohort
    // must still warn. Only a replacement that actually replaced the document
    // moves the generation and makes this cohort stale.
    if (result.status !== 'failed' || committedGeneration !== committedProject.generation) {
        return;
    }
    const failedDevices = result.devices.filter((device) => device.status === 'failed');
    logger.warn('[Project] Devices of the opened project failed to load:', failedDevices);

    const tracks = getAllTracks();
    const descriptions = failedDevices.flatMap((device) => describeDevice(tracks, device.deviceId) ?? []);
    notifyUser(
        `Could not load ${summarizeDevices(descriptions, failedDevices.length)}. ` +
            'The project is open; reload it to retry the unavailable instruments or devices.',
        'warning'
    );
}
