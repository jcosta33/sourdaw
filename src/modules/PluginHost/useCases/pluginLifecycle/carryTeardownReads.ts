import { logger } from '#/infra/logger/appLogger';

import { carriedExternalPluginStateFence, carriedExternalPluginStates } from './carriedExternalPluginStates';
import { externalPluginRestoreFailures } from './externalPluginRestoreFailures';
import { loadedExternalInstancePluginIds, loadedExternalInstancePluginNames } from './loadedExternalInstances';

import type { TeardownStateReads } from './readLiveStatesForTeardown';

/**
 * The plugin of a torn-down instance still loaded although the batch holds no
 * current read of it: it was activated after its read started, so the teardown
 * destroyed live state nobody read. A failed restore has no authoritative live
 * state to lose.
 */
function destroyedUnreadPluginId(instanceId: string): string | undefined {
    if (externalPluginRestoreFailures.has(instanceId)) {
        return undefined;
    }
    return loadedExternalInstancePluginIds.get(instanceId);
}

/** The log names the instance by its ids; the answer names the device for the musician. */
function recordLost(
    lostDeviceNames: Set<string | undefined>,
    instanceId: string,
    pluginId: string,
    pluginName: string | undefined
): void {
    logger.warn(`External plugin ${pluginId} instance ${instanceId} lost unsaved state in a teardown.`);
    lostDeviceNames.add(pluginName);
}

/**
 * Carry the pre-teardown reads of the instances the teardown actually
 * destroyed, and answer the device names whose live state that teardown lost,
 * `undefined` standing for a lost instance with no device name. A read
 * for an instance that survived is discarded: an aborted retire or a failed
 * unload must not leave a carry that later overrides newer saved state. A
 * `nothing` read leaves an older carry for that id standing.
 *
 * A batch that started before the carries were dropped belongs to the project
 * that drop retired, so it is discarded whole: no carry, and no loss reported
 * for edits the outgoing project no longer offers to keep. A read whose
 * instance's carry slot moved on since it started, or an instance the batch
 * never read, is not carried: a newer teardown, activation or rejected restore
 * already decided that slot. Such an instance is still reported when it is
 * loaded, since the teardown then destroyed live state that was never read.
 */
export function carryTeardownReads(
    reads: TeardownStateReads,
    tornDownInstanceIds: Iterable<string>
): ReadonlySet<string | undefined> {
    const lostDeviceNames = new Set<string | undefined>();
    if (reads.generation !== carriedExternalPluginStateFence.generation()) {
        return lostDeviceNames;
    }
    for (const instanceId of tornDownInstanceIds) {
        const stamped = reads.byInstanceId.get(instanceId);
        if (stamped === undefined || stamped.slotVersion !== carriedExternalPluginStateFence.slotVersion(instanceId)) {
            const unreadPluginId = destroyedUnreadPluginId(instanceId);
            if (unreadPluginId !== undefined) {
                const pluginName = loadedExternalInstancePluginNames.get(instanceId);
                recordLost(lostDeviceNames, instanceId, unreadPluginId, pluginName);
            }
            continue;
        }
        const { read } = stamped;
        if (read.status === 'carried') {
            const { pluginId, portableId, stateChunk } = read;
            carriedExternalPluginStates.set(instanceId, { pluginId, portableId, stateChunk });
            carriedExternalPluginStateFence.advanceSlot(instanceId);
        } else if (read.status === 'lost') {
            recordLost(lostDeviceNames, instanceId, read.pluginId, read.pluginName);
        }
    }
    return lostDeviceNames;
}
