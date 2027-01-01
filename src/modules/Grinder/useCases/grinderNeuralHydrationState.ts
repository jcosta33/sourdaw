import { rectifierHeavyInstallations } from './grinderParamBridge/rectifierHeavyInstallationState';

type GrinderHydrationChannel = 'web' | 'dual';

export type GrinderHydrationToken = Readonly<{
    projectEpoch: number;
    channel: GrinderHydrationChannel;
    generation: number;
}>;

export type GrinderExplicitSyncToken = Readonly<{
    projectEpoch: number;
    syncGeneration: number;
}>;

let projectEpoch = 0;
const webGenerationByDevice = new Map<string, number>();
const dualGenerationByDevice = new Map<string, number>();
const syncGenerationByDevice = new Map<string, number>();
const lastHydratedDigestByDevice = new Map<string, string>();
const lastIssueKeyByDevice = new Map<string, string>();
const lastBuiltinSlotByDevice = new Map<string, number | null>();
const importedActiveDevices = new Set<string>();
const webLoadedModelDevices = new Set<string>();
const dualLoadedModelDevices = new Set<string>();

export type GrinderLoadedModelSnapshot = Readonly<{
    web: boolean;
    dual: boolean;
}>;

function bumpChannelGeneration(map: Map<string, number>, deviceId: string): number {
    const next = (map.get(deviceId) ?? 0) + 1;
    map.set(deviceId, next);
    return next;
}

function bumpIfPresent(map: Map<string, number>, deviceId: string): void {
    if (map.has(deviceId)) {
        bumpChannelGeneration(map, deviceId);
    }
}

function generationMapFor(channel: GrinderHydrationChannel): Map<string, number> {
    return channel === 'web' ? webGenerationByDevice : dualGenerationByDevice;
}

function invalidateDeviceState(deviceId: string): void {
    bumpIfPresent(webGenerationByDevice, deviceId);
    bumpIfPresent(dualGenerationByDevice, deviceId);
    bumpIfPresent(syncGenerationByDevice, deviceId);
    lastHydratedDigestByDevice.delete(deviceId);
    lastIssueKeyByDevice.delete(deviceId);
    lastBuiltinSlotByDevice.delete(deviceId);
    importedActiveDevices.delete(deviceId);
    webLoadedModelDevices.delete(deviceId);
    dualLoadedModelDevices.delete(deviceId);
    rectifierHeavyInstallations.delete(deviceId);
}

function collectTrackedDeviceIds(): Set<string> {
    const ids = new Set<string>([...importedActiveDevices, ...webLoadedModelDevices, ...dualLoadedModelDevices]);
    const maps: ReadonlyArray<ReadonlyMap<string, unknown>> = [
        webGenerationByDevice,
        dualGenerationByDevice,
        syncGenerationByDevice,
        lastHydratedDigestByDevice,
        lastIssueKeyByDevice,
        lastBuiltinSlotByDevice,
    ];
    for (const map of maps) {
        for (const id of map.keys()) {
            ids.add(id);
        }
    }
    return ids;
}

/**
 * Runtime coordination state for live Grinder `.nam` model hydration.
 * Isolates Web-only (`audioDevice.loaded`) and dual CRDT reconciliation
 * fences so concurrent cold restores do not cancel one another, preserves
 * imported-active tracking across unavailable/ambiguous issues, legacy
 * scalar-only captures, model-less syncs, and reloads, and fences stale async
 * completions across explicit writes, device removal, and project switches.
 */
export const grinderNeuralHydration = {
    begin(deviceId: string, channel: GrinderHydrationChannel = 'dual'): GrinderHydrationToken {
        const generation = bumpChannelGeneration(generationMapFor(channel), deviceId);
        return { projectEpoch, channel, generation };
    },
    beginExplicitSync(deviceId: string): GrinderExplicitSyncToken {
        const syncGeneration = bumpChannelGeneration(syncGenerationByDevice, deviceId);
        return { projectEpoch, syncGeneration };
    },
    isCurrent(deviceId: string, token: GrinderHydrationToken): boolean {
        return (
            token.projectEpoch === projectEpoch && generationMapFor(token.channel).get(deviceId) === token.generation
        );
    },
    isExplicitSyncCurrent(deviceId: string, token: GrinderExplicitSyncToken): boolean {
        return token.projectEpoch === projectEpoch && syncGenerationByDevice.get(deviceId) === token.syncGeneration;
    },
    invalidateDevice(deviceId: string): void {
        invalidateDeviceState(deviceId);
    },
    pruneAbsentDevices(liveGrinderIds: ReadonlySet<string>): void {
        for (const deviceId of collectTrackedDeviceIds()) {
            if (!liveGrinderIds.has(deviceId)) {
                invalidateDeviceState(deviceId);
            }
        }
    },
    lastHydratedDigest(deviceId: string): string | undefined {
        return lastHydratedDigestByDevice.get(deviceId);
    },
    hasObservedBuiltinSlot(deviceId: string): boolean {
        return lastBuiltinSlotByDevice.has(deviceId);
    },
    lastBuiltinSlot(deviceId: string): number | null | undefined {
        return lastBuiltinSlotByDevice.get(deviceId);
    },
    observeBuiltinSlot(deviceId: string, slot: number | null): void {
        if (!lastBuiltinSlotByDevice.has(deviceId)) {
            lastBuiltinSlotByDevice.set(deviceId, slot);
        }
    },
    recordBuiltinSlot(deviceId: string, slot: number | null): void {
        lastBuiltinSlotByDevice.set(deviceId, slot);
    },
    lastIssueKey(deviceId: string): string | undefined {
        return lastIssueKeyByDevice.get(deviceId);
    },
    needsBuiltinRevert(deviceId: string): boolean {
        return (
            lastHydratedDigestByDevice.has(deviceId) ||
            importedActiveDevices.has(deviceId) ||
            webLoadedModelDevices.has(deviceId) ||
            dualLoadedModelDevices.has(deviceId)
        );
    },
    snapshotLoadedModels(deviceId: string): GrinderLoadedModelSnapshot {
        return {
            web: webLoadedModelDevices.has(deviceId),
            dual: dualLoadedModelDevices.has(deviceId),
        };
    },
    markImportedPending(deviceId: string): void {
        lastBuiltinSlotByDevice.delete(deviceId);
        importedActiveDevices.add(deviceId);
    },
    markHydrated(deviceId: string, modelDigest: string): void {
        bumpChannelGeneration(syncGenerationByDevice, deviceId);
        lastHydratedDigestByDevice.set(deviceId, modelDigest);
        lastIssueKeyByDevice.delete(deviceId);
        lastBuiltinSlotByDevice.delete(deviceId);
        importedActiveDevices.add(deviceId);
        webLoadedModelDevices.add(deviceId);
        dualLoadedModelDevices.add(deviceId);
    },
    markWebHydrated(deviceId: string, modelDigest: string): void {
        if (lastHydratedDigestByDevice.get(deviceId) !== modelDigest) {
            lastHydratedDigestByDevice.delete(deviceId);
        }
        lastIssueKeyByDevice.delete(deviceId);
        importedActiveDevices.add(deviceId);
        webLoadedModelDevices.add(deviceId);
    },
    markIssue(deviceId: string, issueKey: string): void {
        lastHydratedDigestByDevice.delete(deviceId);
        lastIssueKeyByDevice.set(deviceId, issueKey);
        lastBuiltinSlotByDevice.delete(deviceId);
        importedActiveDevices.add(deviceId);
        dualLoadedModelDevices.add(deviceId);
    },
    consumeWebLoadedModel(deviceId: string): boolean {
        const hadWebModel = webLoadedModelDevices.has(deviceId);
        webLoadedModelDevices.delete(deviceId);
        if (hadWebModel) {
            lastHydratedDigestByDevice.delete(deviceId);
        }
        return hadWebModel;
    },
    clearDualLoadedModelOnLegacyNone(deviceId: string): { hadDualModel: boolean; hadWebModel: boolean } {
        const hadDualModel = dualLoadedModelDevices.has(deviceId);
        const hadWebModel = webLoadedModelDevices.has(deviceId);
        lastHydratedDigestByDevice.delete(deviceId);
        lastIssueKeyByDevice.delete(deviceId);
        webLoadedModelDevices.delete(deviceId);
        dualLoadedModelDevices.delete(deviceId);
        importedActiveDevices.add(deviceId);
        return { hadDualModel, hadWebModel };
    },
    rollbackExplicitImportedSync(deviceId: string, priorLoadedModels?: GrinderLoadedModelSnapshot): void {
        lastHydratedDigestByDevice.delete(deviceId);
        importedActiveDevices.add(deviceId);
        if (priorLoadedModels?.web) {
            webLoadedModelDevices.add(deviceId);
        }
        if (priorLoadedModels?.dual) {
            dualLoadedModelDevices.add(deviceId);
        }
    },
    clearHydrated(deviceId: string): void {
        lastHydratedDigestByDevice.delete(deviceId);
        lastIssueKeyByDevice.delete(deviceId);
        importedActiveDevices.delete(deviceId);
        webLoadedModelDevices.delete(deviceId);
        dualLoadedModelDevices.delete(deviceId);
    },
    recordExplicitSync(
        deviceId: string,
        modelDigest: string | null,
        options?: { importedActive?: boolean; preserveDualUnload?: boolean }
    ): GrinderExplicitSyncToken {
        bumpIfPresent(webGenerationByDevice, deviceId);
        bumpIfPresent(dualGenerationByDevice, deviceId);
        const syncGeneration = bumpChannelGeneration(syncGenerationByDevice, deviceId);
        lastIssueKeyByDevice.delete(deviceId);
        if (modelDigest === null) {
            lastHydratedDigestByDevice.delete(deviceId);
            webLoadedModelDevices.delete(deviceId);
            if (options?.preserveDualUnload) {
                dualLoadedModelDevices.add(deviceId);
            } else {
                dualLoadedModelDevices.delete(deviceId);
            }
            if (options?.importedActive) {
                lastBuiltinSlotByDevice.delete(deviceId);
                importedActiveDevices.add(deviceId);
            } else {
                importedActiveDevices.delete(deviceId);
            }
        } else {
            lastHydratedDigestByDevice.set(deviceId, modelDigest);
            lastBuiltinSlotByDevice.delete(deviceId);
            importedActiveDevices.add(deviceId);
            webLoadedModelDevices.add(deviceId);
            dualLoadedModelDevices.add(deviceId);
        }
        return { projectEpoch, syncGeneration };
    },
    resetForProject(): void {
        projectEpoch += 1;
        webGenerationByDevice.clear();
        dualGenerationByDevice.clear();
        syncGenerationByDevice.clear();
        lastHydratedDigestByDevice.clear();
        lastIssueKeyByDevice.clear();
        lastBuiltinSlotByDevice.clear();
        importedActiveDevices.clear();
        webLoadedModelDevices.clear();
        dualLoadedModelDevices.clear();
    },
};
