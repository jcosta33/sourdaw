import { type Device, resolveEligibleDeviceWriteTarget, type Track, trackStore } from '#/modules/Arrangement/stores';
import { getDevicePatchOwnerIncarnation } from '#/modules/Arrangement/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { captureProjectTransitionAuthority } from '#/modules/Project/useCases';
import { DEVICE_TYPE_IDS } from '#/utils/nativeDspDeviceTypes';

type OwnerIncarnation = NonNullable<ReturnType<typeof getDevicePatchOwnerIncarnation>>;

export type GrinderCommitOrigin = {
    trackId: string;
    deviceId: string;
    owner: OwnerIncarnation;
    root: string;
    project: ReturnType<typeof captureProjectTransitionAuthority>;
    deviceIds: readonly string[];
    frozen: Track['frozen'];
};

const pendingByDevice = new Map<string, Promise<void>>();

function findGrinderOwner(trackId: string, deviceId: string): { track: Track; device: Device } | undefined {
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
    const device = track?.devices.find((candidate) => candidate.id === deviceId);
    if (!track || device?.type !== DEVICE_TYPE_IDS.grinder) {
        return undefined;
    }
    return { track, device };
}

function captureGrinderCommitOrigin(deviceId: string): { origin: GrinderCommitOrigin; device: Device } | undefined {
    const root = captureProjectRootIdentity();
    const project = captureProjectTransitionAuthority();
    const target = resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return undefined;
    }
    const found = findGrinderOwner(target.trackId, deviceId);
    const owner = getDevicePatchOwnerIncarnation({ trackId: target.trackId, deviceId });
    if (!found || !owner) {
        return undefined;
    }
    return {
        origin: {
            trackId: target.trackId,
            deviceId,
            owner,
            root,
            project,
            deviceIds: found.track.devices.map((candidate) => candidate.id),
            frozen: found.track.frozen,
        },
        device: found.device,
    };
}

function sameDeviceOrder(expected: readonly string[], devices: readonly Device[]): boolean {
    return expected.length === devices.length && devices.every((candidate, index) => candidate.id === expected[index]);
}

function grinderOriginMatchesCurrent(origin: GrinderCommitOrigin): Device | undefined {
    if (!origin.project.isCurrent() || captureProjectRootIdentity() !== origin.root) {
        return undefined;
    }
    const target = resolveEligibleDeviceWriteTarget(origin.deviceId);
    if (target.status !== 'eligible' || target.trackId !== origin.trackId) {
        return undefined;
    }
    const found = findGrinderOwner(origin.trackId, origin.deviceId);
    if (!found || found.track.frozen !== origin.frozen || !sameDeviceOrder(origin.deviceIds, found.track.devices)) {
        return undefined;
    }
    const owner = getDevicePatchOwnerIncarnation({ trackId: origin.trackId, deviceId: origin.deviceId });
    if (owner?.trackObjectId !== origin.owner.trackObjectId || owner.deviceObjectId !== origin.owner.deviceObjectId) {
        return undefined;
    }
    return found.device;
}

function runSerializedGrinderCommit(deviceId: string, work: (hadPending: boolean) => Promise<void>): Promise<void> {
    const previous = pendingByDevice.get(deviceId);
    const task = (async () => {
        if (previous) {
            await Promise.allSettled([previous]);
        }
        await work(previous !== undefined);
    })().finally(() => {
        if (pendingByDevice.get(deviceId) === task) {
            pendingByDevice.delete(deviceId);
        }
    });

    pendingByDevice.set(deviceId, task);
    return task;
}

export function prepareGrinderCommit(deviceId: string) {
    const captured = captureGrinderCommitOrigin(deviceId);
    if (!captured) {
        return undefined;
    }
    return {
        origin: captured.origin,
        device: captured.device,
        hasPending: () => pendingByDevice.has(deviceId),
        matchesCurrent: () => grinderOriginMatchesCurrent(captured.origin),
        runSerialized: (work: (hadPending: boolean) => Promise<void>) => runSerializedGrinderCommit(deviceId, work),
    };
}
