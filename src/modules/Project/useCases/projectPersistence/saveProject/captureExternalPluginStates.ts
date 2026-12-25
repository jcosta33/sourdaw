import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';
import { isExternalPluginDeviceType } from '#/modules/Arrangement/useCases';
import { executeAppActionBatch } from '#/modules/Command/useCases';
import { captureProjectMutationAuthorization, captureProjectRevision } from '#/modules/CrdtDocument/useCases';
import {
    hasUnresolvedExternalPluginRestoreFailure,
    readExternalPluginStateForCapture,
    recordAcceptedExternalPluginState,
    shouldWarnExternalPluginRestoreFailure,
} from '#/modules/PluginHost/useCases';
import { type AppAction } from '#/utils/handlerContract';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { capturedNativePluginStateCache } from './capturedNativePluginStateCache';
import { warnedExternalPluginCaptureRejections } from './warnedExternalPluginCaptureRejections';

export type ExternalPluginCaptureOutcome = {
    /**
     * Loaded plugins whose state could not be read or whose capture command was
     * rejected before any project write landed, so their live edit is NOT in
     * project truth. The caller must not treat the save as a clean success for
     * those edits.
     */
    readonly rejectedPlugins: readonly string[];
};

type RejectedCapture = {
    readonly instanceId: string;
    readonly pluginName: string;
    readonly authorityToken: object;
};

type DeviceWitness = {
    readonly deviceId: string;
    readonly deviceType: string;
    readonly instanceId: string;
    readonly stateChunk: string | null;
    readonly portableId: string | undefined;
};

function hasExactDeviceWitness(witness: DeviceWitness): boolean {
    const state = trackStore.value;
    if (!state) {
        return false;
    }
    for (const track of state.tracks) {
        const device = track.devices.find((candidate) => candidate.id === witness.deviceId);
        if (!device) {
            continue;
        }
        return (
            device.type === witness.deviceType &&
            device.externalInstanceId === witness.instanceId &&
            (device.externalStateChunk ?? null) === witness.stateChunk
        );
    }
    return false;
}

function recordAcceptedCapture(instanceId: string, stateChunk: string, authorityToken: object): void {
    capturedNativePluginStateCache.set(instanceId, { stateChunk, authorityToken });
    warnedExternalPluginCaptureRejections.delete(instanceId);
    recordAcceptedExternalPluginState(instanceId, stateChunk, authorityToken);
}

function wasCaptureAccepted(read: CapturedRead, instanceId: string): boolean {
    if (read.acceptedStateChunk === read.stateChunk) {
        return true;
    }
    const accepted = capturedNativePluginStateCache.get(instanceId);
    return accepted?.stateChunk === read.stateChunk && accepted.authorityToken === read.authorityToken;
}

function addPreservationWarning(instanceId: string, pluginName: string, preservedPlugins: string[]): void {
    if (shouldWarnExternalPluginRestoreFailure(instanceId)) {
        preservedPlugins.push(pluginName);
    }
}

function rejectOrPreserve(
    rejection: RejectedCapture,
    preservedPlugins: string[],
    rejectedCaptures: RejectedCapture[]
): void {
    if (hasUnresolvedExternalPluginRestoreFailure(rejection.instanceId)) {
        addPreservationWarning(rejection.instanceId, rejection.pluginName, preservedPlugins);
        return;
    }
    rejectedCaptures.push(rejection);
}

function warnOncePerEpisode(rejectedCaptures: readonly RejectedCapture[]): void {
    const unwarned = rejectedCaptures.filter(
        ({ instanceId, authorityToken }) => warnedExternalPluginCaptureRejections.get(instanceId) !== authorityToken
    );
    for (const { instanceId, authorityToken } of unwarned) {
        warnedExternalPluginCaptureRejections.set(instanceId, authorityToken);
    }
    if (unwarned.length === 0) {
        return;
    }
    notifyUser(
        `The latest state of ${unwarned.map((rejection) => rejection.pluginName).join(', ')} could not be saved — the project still reports unsaved changes, so save again to retry.`,
        'warning'
    );
}

function warnPreservedPlugins(preservedPlugins: readonly string[]): void {
    if (preservedPlugins.length === 0) {
        return;
    }
    notifyUser(
        `Saved state was preserved for ${preservedPlugins.join(', ')} after a failed restore — edits made in the plugin since were not captured.`,
        'warning'
    );
}

function isAcceptedBatchStatus(status: string): boolean {
    return status === 'committed' || status === 'committed-with-warning' || status === 'ambiguous';
}

type CapturedRead = Extract<Awaited<ReturnType<typeof readExternalPluginStateForCapture>>, { status: 'captured' }>;

type CapturePayload = Extract<Extract<AppAction, { type: 'setExternalPluginState' }>['payload'], { intent: 'capture' }>;

/**
 * Whether there is nothing to commit. A chunk the project already stores is
 * recorded as accepted here, whether or not its id still needs writing.
 */
function acceptStoredCapture(read: CapturedRead, { instanceId, stateChunk, portableId }: DeviceWitness): boolean {
    // An unchanged host state must not replace a newer chunk, whichever id is stored beside it.
    if (read.stateChunk !== stateChunk) {
        return wasCaptureAccepted(read, instanceId);
    }
    recordAcceptedCapture(instanceId, read.stateChunk, read.authorityToken);
    // An older device with unchanged state still needs the id written beside it.
    return read.portableId === undefined || read.portableId === portableId;
}

/** One captured state as a Command, refused once the project, the device or the plugin runtime has moved on. */
function commitCapturedState(
    read: CapturedRead,
    witness: DeviceWitness,
    originalRevision: ReturnType<typeof captureProjectRevision>,
    mutationIsAuthorized: ReturnType<typeof captureProjectMutationAuthorization>
): ReturnType<typeof executeAppActionBatch> {
    const payload: CapturePayload = {
        intent: 'capture',
        deviceId: witness.deviceId,
        stateChunk: read.stateChunk,
        expectedInstanceId: witness.instanceId,
        expectedStateChunk: witness.stateChunk,
    };
    if (read.portableId !== undefined) {
        payload.portableId = read.portableId;
    }
    let ownerBound = false;
    return executeAppActionBatch([{ type: 'setExternalPluginState', payload }], {
        groupLabel: 'Capture plugin state',
        skipMacroRecording: true,
        authorizeFirstHandler: () => {
            ownerBound = true;
            if (!mutationIsAuthorized()) {
                return 'Project changed while plugin state was captured';
            }
            if (captureProjectRevision() !== originalRevision) {
                return 'Project revision changed while plugin state was captured';
            }
            if (!hasExactDeviceWitness(witness)) {
                return 'Plugin device changed while its state was captured';
            }
            if (!read.isCurrent()) {
                return 'Plugin runtime changed while its state was captured';
            }
            return null;
        },
        shouldExecute: () => !ownerBound || (mutationIsAuthorized() && read.isCurrent()),
    });
}

/**
 * Capture every loaded native plugin through a revision-, device-, and
 * native-generation-bound Command commit.
 */
export async function captureExternalPluginStates(): Promise<ExternalPluginCaptureOutcome> {
    const openingState = trackStore.value;
    if (!openingState) {
        return { rejectedPlugins: [] };
    }

    const preservedPlugins: string[] = [];
    const rejectedCaptures: RejectedCapture[] = [];

    for (const track of openingState.tracks) {
        for (const openingDevice of track.devices) {
            const instanceId = openingDevice.externalInstanceId;
            if (!isExternalPluginDeviceType(openingDevice.type) || !instanceId) {
                continue;
            }

            const pluginName = openingDevice.externalPluginId ?? openingDevice.name;
            const witness: DeviceWitness = {
                deviceId: openingDevice.id,
                deviceType: openingDevice.type,
                instanceId,
                stateChunk: openingDevice.externalStateChunk ?? null,
                portableId: openingDevice.externalPluginPortableId,
            };
            const originalRevision = captureProjectRevision();
            const mutationIsAuthorized = captureProjectMutationAuthorization();
            const read = await readExternalPluginStateForCapture(instanceId);

            if (read.status === 'preserve') {
                if (read.reason === 'restore-failed') {
                    addPreservationWarning(instanceId, pluginName, preservedPlugins);
                }
                continue;
            }
            if (read.status === 'stale' || read.status === 'unreadable') {
                rejectOrPreserve(
                    { instanceId, pluginName, authorityToken: read.authorityToken },
                    preservedPlugins,
                    rejectedCaptures
                );
                continue;
            }

            const rejection = { instanceId, pluginName, authorityToken: read.authorityToken };
            if (!read.isCurrent() || captureProjectRevision() !== originalRevision || !hasExactDeviceWitness(witness)) {
                rejectOrPreserve(rejection, preservedPlugins, rejectedCaptures);
                continue;
            }

            if (acceptStoredCapture(read, witness)) {
                continue;
            }

            const result = await commitCapturedState(read, witness, originalRevision, mutationIsAuthorized);

            if (isAcceptedBatchStatus(result.status)) {
                recordAcceptedCapture(instanceId, read.stateChunk, read.authorityToken);
                continue;
            }
            // An id-only write carries the chunk already stored, so no state is unsaved and the next Save retries it.
            if (read.stateChunk === witness.stateChunk) {
                logger.warn(`Plugin id write for device ${witness.deviceId} was not accepted: ${result.status}.`);
                continue;
            }
            rejectOrPreserve(rejection, preservedPlugins, rejectedCaptures);
        }
    }

    warnPreservedPlugins(preservedPlugins);
    warnOncePerEpisode(rejectedCaptures);
    return { rejectedPlugins: rejectedCaptures.map((rejection) => rejection.pluginName) };
}
