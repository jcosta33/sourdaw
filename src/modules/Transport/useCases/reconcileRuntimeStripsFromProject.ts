import { logger } from '#/infra/logger/appLogger';
import { getTrackEligibility, shouldCreateLiveTrackStrip, trackStore, type Track } from '#/modules/Arrangement/stores';
import { applySoloLogic, projectTrackToLiveStrip, runtimeGraphTopology } from '#/modules/Arrangement/useCases';
import {
    applyRuntimeGraphDelta,
    deactivateTrackStrip,
    getRuntimeGraphRevision,
    getSidechainTargetCapability,
    getTrackStrip,
    hostsPadOutputs,
    listLiveRuntimeGraphTopology,
    matchesRuntimeDeviceChainTopology,
    reconcileAutoInputMonitoring,
    removeBusStrip,
    removeSend,
    removeTrackStrip,
    resolveToasterPadBinding,
    unwireSidechainRoute,
} from '#/modules/AudioEngine/useCases';
import { captureProjectRevision, captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { ensureBusStrip, getAllSidechainRoutes, wireSidechainRoutes } from '#/modules/Routing/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { hasRoutingCycle } from '#/utils/routingCycle';

import { selectDeviceChainDeltaOperation } from './selectDeviceChainDeltaOperation';

type PadBinding = Readonly<{ toasterParentTrackId: string; padIndex: number }>;
type ExternalPluginActivation = Promise<
    { status: 'active' } | { status: 'disabled'; message: string } | { status: 'failed'; reason: string }
>;
type TrackFailure = Readonly<{ trackId: string; reason: string }>;

export type ReconcileRuntimeStripsResult =
    | Readonly<{
          status: 'reconciled';
          reconciledTrackIds: string[];
          preservedTrackIds: string[];
          removedTrackIds: string[];
      }>
    | Readonly<{
          status: 'superseded';
      }>
    | Readonly<{
          status: 'failed';
          retryable: true;
          failedTrackIds: string[];
          reason: string;
      }>;

let reconcileGeneration = 0;

function matchesPadBinding(existing: PadBinding | undefined, expected: PadBinding | undefined): boolean {
    if (!existing && !expected) {
        return true;
    }
    return (
        existing !== undefined &&
        expected !== undefined &&
        existing.toasterParentTrackId === expected.toasterParentTrackId &&
        existing.padIndex === expected.padIndex
    );
}

function orderLiveTracksForReconcile<TTrack extends { id: string; outputId: string }>(
    liveTracks: readonly TTrack[]
): TTrack[] {
    const counts = new Map<string, number>();
    for (const track of liveTracks) {
        counts.set(track.id, (counts.get(track.id) ?? 0) + 1);
    }
    const uniqueById = new Map<string, TTrack>();
    for (const track of liveTracks) {
        if (counts.get(track.id) === 1) {
            uniqueById.set(track.id, track);
        }
    }
    const ordered: TTrack[] = [];
    const visited = new Set<string>();
    const visiting = new Set<string>();
    function visit(track: TTrack): void {
        if (visited.has(track.id) || visiting.has(track.id)) {
            return;
        }
        visiting.add(track.id);
        const target = uniqueById.get(track.outputId);
        if (target) {
            visit(target);
        }
        visiting.delete(track.id);
        visited.add(track.id);
        ordered.push(track);
    }
    for (const track of liveTracks) {
        visit(track);
    }
    return ordered;
}

function findInvalidLiveOwners(tracks: readonly Track[], liveTrackStripIds: readonly string[]): string[] {
    const counts = new Map<string, number>();
    for (const track of tracks) {
        counts.set(track.id, (counts.get(track.id) ?? 0) + 1);
    }
    const liveIds = new Set(liveTrackStripIds);
    const invalidIds = new Set<string>();
    for (const track of tracks) {
        const hasDuplicate = (counts.get(track.id) ?? 0) > 1;
        if (track.kind === 'bus' && counts.get(track.id) !== 1) {
            invalidIds.add(track.id);
        }
        if (hasDuplicate && (liveIds.has(track.id) || shouldCreateLiveTrackStrip(track, hostsPadOutputs))) {
            invalidIds.add(track.id);
        }
    }
    return Array.from(invalidIds);
}

function hasPersistedLiveRoutingCycle(tracks: readonly Track[]): boolean {
    const owners = new Map<string, Track | null>();
    for (const track of tracks) {
        owners.set(track.id, owners.has(track.id) ? null : track);
    }
    function acceptsEndpoint(targetId: string): boolean {
        const target = owners.get(targetId);
        if (target === undefined) {
            return true;
        }
        return target ? getTrackEligibility(target.kind).acceptsRoutingEndpoint : false;
    }
    const liveTracks = tracks.filter(
        (track) => shouldCreateLiveTrackStrip(track, hostsPadOutputs) && owners.get(track.id) === track
    );
    const liveIds = new Set(liveTracks.map((track) => track.id));
    const sidechainTargets = new Map<string, Set<string>>();
    for (const track of liveTracks) {
        const deviceIds = new Set<string>();
        for (const device of track.devices) {
            if (getSidechainTargetCapability(device.type)) {
                deviceIds.add(device.id);
            }
        }
        sidechainTargets.set(track.id, deviceIds);
    }
    return hasRoutingCycle({
        tracks: liveTracks.map((track) => ({
            id: track.id,
            outputId:
                track.outputId !== 'master' && track.outputId !== 'hw_out' && acceptsEndpoint(track.outputId)
                    ? track.outputId
                    : undefined,
            sends: track.sends.filter((send) => acceptsEndpoint(send.busId)),
        })),
        sidechainRoutes: getAllSidechainRoutes().filter(
            (route) =>
                liveIds.has(route.sourceTrackId) &&
                sidechainTargets.get(route.targetTrackId)?.has(route.targetDeviceId) === true
        ),
    });
}

function buildBeforeChainNode(
    trackId: string,
    kind: Track['kind'],
    strip: NonNullable<ReturnType<typeof getTrackStrip>>
) {
    return {
        id: trackId,
        kind,
        devices: strip.deviceNodes.map((device) => {
            let parameterIds: string[] = [];
            if (device.parameterIds) {
                parameterIds = [...device.parameterIds].sort((left, right) => left.localeCompare(right));
            }
            if (device.externalInstanceId !== undefined) {
                return {
                    id: device.deviceId,
                    type: device.type,
                    externalInstanceId: device.externalInstanceId,
                    parameterIds,
                };
            }
            return {
                id: device.deviceId,
                type: device.type,
                parameterIds,
            };
        }),
    };
}

function reportReconcileFailure(failures: readonly TrackFailure[]): ReconcileRuntimeStripsResult {
    const failedTrackIds = failures.map((failure) => failure.trackId);
    const detail = failures.map((failure) => `${failure.trackId}: ${failure.reason}`).join('; ');
    const message =
        `Audio strip reconciliation failed after branch switch (${failedTrackIds.join(', ')}): ${detail}. ` +
        'Repair the audio graph or switch branches again to retry.';
    logger.warn(`[reconcileRuntimeStripsFromProject] ${message}`);
    notifyUser(message, 'error');
    return { status: 'failed', retryable: true, failedTrackIds, reason: detail };
}

function retireDepartedTopology(params: {
    live: ReturnType<typeof listLiveRuntimeGraphTopology>;
    busTracks: readonly Track[];
    liveTracks: readonly Track[];
}): string[] {
    const { live, busTracks, liveTracks } = params;
    const expectedBusIds = new Set(busTracks.map((track) => track.id));
    const expectedLiveIds = new Set(liveTracks.map((track) => track.id));
    const removedTrackIds: string[] = [];

    for (const busId of live.busStripIds) {
        if (!expectedBusIds.has(busId)) {
            removeBusStrip(busId);
            removedTrackIds.push(busId);
        }
    }
    for (const trackId of live.trackStripIds) {
        if (!expectedLiveIds.has(trackId)) {
            removeTrackStrip(trackId);
            if (!removedTrackIds.includes(trackId)) {
                removedTrackIds.push(trackId);
            }
        }
    }

    const expectedSends = new Set<string>();
    for (const track of liveTracks) {
        for (const send of track.sends) {
            expectedSends.add(`${track.id}→${send.busId}`);
        }
    }
    for (const edge of live.sendEdges) {
        if (!expectedSends.has(`${edge.sourceTrackId}→${edge.busId}`)) {
            removeSend(edge.sourceTrackId, edge.busId);
        }
    }

    const expectedSidechains = new Set(
        getAllSidechainRoutes().map((route) => `${route.sourceTrackId}→${route.targetTrackId}→${route.targetDeviceId}`)
    );
    for (const edge of live.sidechainEdges) {
        if (!expectedSidechains.has(`${edge.sourceTrackId}→${edge.targetTrackId}→${edge.targetDeviceId}`)) {
            unwireSidechainRoute(edge.sourceTrackId, edge.targetDeviceId);
        }
    }

    return removedTrackIds;
}

function unwireSidechainsTargetingTrack(live: ReturnType<typeof listLiveRuntimeGraphTopology>, trackId: string): void {
    for (const edge of live.sidechainEdges) {
        if (edge.targetTrackId === trackId) {
            unwireSidechainRoute(edge.sourceTrackId, edge.targetDeviceId);
        }
    }
}

function applyChangedDeviceChainDelta(params: {
    trackId: string;
    live: ReturnType<typeof listLiveRuntimeGraphTopology>;
    existingStrip: NonNullable<ReturnType<typeof getTrackStrip>>;
    expectedNode: ReturnType<typeof runtimeGraphTopology.createWebAudioNode>;
    projectRevision: string;
}): string | null {
    const { trackId, live, existingStrip, expectedNode, projectRevision } = params;
    const beforeNode = buildBeforeChainNode(trackId, expectedNode.kind, existingStrip);
    const operation = selectDeviceChainDeltaOperation(beforeNode.devices, expectedNode.devices);
    if (operation === 'replace-device-chain' || operation === 'remove-device') {
        unwireSidechainsTargetingTrack(live, trackId);
    }
    const result = applyRuntimeGraphDelta({
        schemaVersion: 1,
        command: 'replace-track-device-chain',
        correlation: { appRevision: getRuntimeGraphRevision(), projectRevision },
        operation,
        before: beforeNode,
        after: expectedNode,
        parameters: [],
    });
    if (result.acceptance !== 'accepted' || result.application !== 'applied') {
        deactivateTrackStrip(trackId);
        return result.reason;
    }
    return null;
}

function reconcileChangedStripDeltas(params: {
    track: Track;
    tracks: readonly Track[];
    live: ReturnType<typeof listLiveRuntimeGraphTopology>;
    existingStrip: NonNullable<ReturnType<typeof getTrackStrip>>;
    expectedNode: ReturnType<typeof runtimeGraphTopology.createWebAudioNode>;
    chainMatches: boolean;
    outputMatches: boolean;
    padBindingMatches: boolean;
    projectRevision: string;
}): string | null {
    const {
        track,
        tracks,
        live,
        existingStrip,
        expectedNode,
        chainMatches,
        outputMatches,
        padBindingMatches,
        projectRevision,
    } = params;

    if (!padBindingMatches) {
        deactivateTrackStrip(track.id);
        return null;
    }

    if (!chainMatches) {
        const failure = applyChangedDeviceChainDelta({
            trackId: track.id,
            live,
            existingStrip,
            expectedNode,
            projectRevision,
        });
        if (failure !== null) {
            return failure;
        }
    }

    if (existingStrip.outputId !== undefined && !outputMatches) {
        let targetTrack: Track | undefined;
        if (track.outputId !== 'master' && track.outputId !== 'hw_out') {
            targetTrack = tracks.find((candidate) => candidate.id === track.outputId);
        }
        const nodes = [expectedNode];
        if (targetTrack) {
            nodes.push(runtimeGraphTopology.createWebAudioNode(targetTrack));
        }
        const result = applyRuntimeGraphDelta({
            schemaVersion: 1,
            command: 'set-track-output',
            correlation: { appRevision: getRuntimeGraphRevision(), projectRevision },
            nodes,
            edges: [{ kind: 'output', sourceId: track.id, targetId: track.outputId }],
            parameters: [],
        });
        if (result.acceptance !== 'accepted' || result.application !== 'applied') {
            deactivateTrackStrip(track.id);
            return result.reason;
        }
    }

    return null;
}

function handleMissingTracks(live: ReturnType<typeof listLiveRuntimeGraphTopology>): ReconcileRuntimeStripsResult {
    if (live.trackStripIds.length === 0 && live.busStripIds.length === 0) {
        return { status: 'reconciled', reconciledTrackIds: [], preservedTrackIds: [], removedTrackIds: [] };
    }
    for (const busId of live.busStripIds) {
        removeBusStrip(busId);
    }
    for (const trackId of live.trackStripIds) {
        removeTrackStrip(trackId);
    }
    const missingOwnerIds = Array.from(new Set([...live.trackStripIds, ...live.busStripIds]));
    return reportReconcileFailure(
        missingOwnerIds.map((trackId) => ({
            trackId,
            reason: 'Project tracks are unavailable after branch switch',
        }))
    );
}

function handleInvalidOwners(
    live: ReturnType<typeof listLiveRuntimeGraphTopology>,
    invalidOwnerIds: readonly string[]
): ReconcileRuntimeStripsResult {
    for (const edge of live.sidechainEdges) {
        unwireSidechainRoute(edge.sourceTrackId, edge.targetDeviceId);
    }
    for (const edge of live.sendEdges) {
        removeSend(edge.sourceTrackId, edge.busId);
    }
    for (const busId of live.busStripIds) {
        removeBusStrip(busId);
    }
    for (const trackId of live.trackStripIds) {
        removeTrackStrip(trackId);
    }
    return reportReconcileFailure(
        invalidOwnerIds.map((trackId) => ({
            trackId,
            reason: 'Ambiguous bus or live track owner',
        }))
    );
}

function handleRoutingCycle(liveTracks: readonly Track[]): ReconcileRuntimeStripsResult {
    const failures: TrackFailure[] = [];
    for (const track of liveTracks) {
        if (getTrackStrip(track.id)) {
            deactivateTrackStrip(track.id);
        }
        failures.push({ trackId: track.id, reason: 'Persisted live routing contains a routing cycle' });
    }
    return reportReconcileFailure(failures);
}

function inspectTrackStripState(
    track: Track,
    tracks: readonly Track[],
    live: ReturnType<typeof listLiveRuntimeGraphTopology>
) {
    const existingStrip = getTrackStrip(track.id);
    const expectedNode = runtimeGraphTopology.createWebAudioNode(track);
    const expectedPadBinding = resolveToasterPadBinding(tracks, track.id);
    const existingPadBinding = live.getToasterPadBinding(track.id);
    const chainMatches = existingStrip !== undefined && matchesRuntimeDeviceChainTopology(expectedNode);
    const outputMatches = existingStrip?.outputId === track.outputId;
    const padBindingMatches = matchesPadBinding(existingPadBinding, expectedPadBinding);
    const unchanged =
        existingStrip !== undefined &&
        existingStrip.outputId !== undefined &&
        chainMatches &&
        outputMatches &&
        padBindingMatches;
    return { existingStrip, expectedNode, chainMatches, outputMatches, padBindingMatches, unchanged };
}

function reconcileOneTrack(params: {
    track: Track;
    tracks: readonly Track[];
    live: ReturnType<typeof listLiveRuntimeGraphTopology>;
    projectRevision: string;
    externalPluginActivations: Array<{ trackId: string; activation: ExternalPluginActivation }>;
}): { status: 'preserved' | 'reconciled' } | { status: 'failed'; reason: string } {
    const { track, tracks, live, projectRevision, externalPluginActivations } = params;
    const { existingStrip, expectedNode, chainMatches, outputMatches, padBindingMatches, unchanged } =
        inspectTrackStripState(track, tracks, live);

    if (existingStrip && !unchanged) {
        const deltaFailure = reconcileChangedStripDeltas({
            track,
            tracks,
            live,
            existingStrip,
            expectedNode,
            chainMatches,
            outputMatches,
            padBindingMatches,
            projectRevision,
        });
        if (deltaFailure !== null) {
            return { status: 'failed', reason: deltaFailure };
        }
    }

    const outcome = projectTrackToLiveStrip({
        trackId: track.id,
        deferSends: true,
        deferSidechainWiring: true,
        activateDormantExternalPlugins: true,
        onExternalPluginActivation: (activation) => {
            externalPluginActivations.push({ trackId: track.id, activation });
        },
    });
    if (outcome?.acceptance !== 'accepted' || outcome.application !== 'applied') {
        if (getTrackStrip(track.id)) {
            deactivateTrackStrip(track.id);
        }
        return {
            status: 'failed',
            reason: outcome?.reason ?? `Track strip initialization did not produce an outcome for ${track.id}`,
        };
    }

    return { status: unchanged ? 'preserved' : 'reconciled' };
}

async function finalizeReconciledGraph(params: {
    busTracks: readonly Track[];
    liveTracks: readonly Track[];
    reconciledTrackIds: string[];
    preservedTrackIds: string[];
    removedTrackIds: string[];
    externalPluginActivations: Array<{ trackId: string; activation: ExternalPluginActivation }>;
    isStale: () => boolean;
}): Promise<ReconcileRuntimeStripsResult> {
    const {
        busTracks,
        liveTracks,
        reconciledTrackIds,
        preservedTrackIds,
        removedTrackIds,
        externalPluginActivations,
        isStale,
    } = params;

    for (const bus of busTracks) {
        ensureBusStrip(bus.id);
    }
    for (const track of liveTracks) {
        const routing = projectTrackToLiveStrip({ mode: 'sends', trackId: track.id });
        if (routing.status === 'rejected') {
            return reportReconcileFailure([{ trackId: track.id, reason: routing.reason }]);
        }
    }
    wireSidechainRoutes();
    reconcileAutoInputMonitoring();

    if (externalPluginActivations.length > 0) {
        const settled = await Promise.all(
            externalPluginActivations.map(async ({ trackId, activation }) => {
                const outcome = await activation.catch((error: unknown) => ({
                    status: 'failed' as const,
                    reason: error instanceof Error ? error.message : String(error),
                }));
                return { trackId, outcome };
            })
        );
        if (isStale()) {
            return { status: 'superseded' };
        }
        const pluginFailures = settled
            .filter(
                (entry): entry is { trackId: string; outcome: { status: 'failed'; reason: string } } =>
                    entry.outcome.status === 'failed'
            )
            .map(({ trackId, outcome }) => ({ trackId, reason: outcome.reason }));
        if (pluginFailures.length > 0) {
            return reportReconcileFailure(pluginFailures);
        }
    }

    return { status: 'reconciled', reconciledTrackIds, preservedTrackIds, removedTrackIds };
}

/**
 * Selectively reconciles live Web Audio strips against the currently projected
 * branch document through validated graph-delta and strip-initialization paths.
 * Never performs a blanket `resetGraph()` and fences async plugin activation
 * by generation, root identity, and project revision.
 */
export async function reconcileRuntimeStripsFromProject(): Promise<ReconcileRuntimeStripsResult> {
    const generation = ++reconcileGeneration;
    const rootIdentity = captureProjectRootIdentity();
    const projectRevision = captureProjectRevision();
    function isStale(): boolean {
        return (
            generation !== reconcileGeneration ||
            captureProjectRootIdentity() !== rootIdentity ||
            captureProjectRevision() !== projectRevision
        );
    }

    const live = listLiveRuntimeGraphTopology();
    const tracks = trackStore.value?.tracks;
    if (!tracks) {
        return handleMissingTracks(live);
    }

    const invalidOwnerIds = findInvalidLiveOwners(tracks, live.trackStripIds);
    if (invalidOwnerIds.length > 0) {
        return handleInvalidOwners(live, invalidOwnerIds);
    }

    const busTracks = tracks.filter((track) => track.kind === 'bus');
    const liveTracks = tracks.filter((track) => shouldCreateLiveTrackStrip(track, hostsPadOutputs));
    const removedTrackIds = retireDepartedTopology({ live, busTracks, liveTracks });
    if (hasPersistedLiveRoutingCycle(tracks)) {
        return handleRoutingCycle(liveTracks);
    }

    applySoloLogic({ resetSavedGains: true, applyActions: false });
    const reconciledTrackIds: string[] = [];
    const preservedTrackIds: string[] = [];
    const failures: TrackFailure[] = [];
    const externalPluginActivations: Array<{ trackId: string; activation: ExternalPluginActivation }> = [];

    for (const track of orderLiveTracksForReconcile(liveTracks)) {
        if (isStale()) {
            return { status: 'superseded' };
        }
        const outcome = reconcileOneTrack({ track, tracks, live, projectRevision, externalPluginActivations });
        if (outcome.status === 'failed') {
            failures.push({ trackId: track.id, reason: outcome.reason });
        } else if (outcome.status === 'preserved') {
            preservedTrackIds.push(track.id);
        } else {
            reconciledTrackIds.push(track.id);
        }
    }

    if (failures.length > 0) {
        return reportReconcileFailure(failures);
    }
    if (isStale()) {
        return { status: 'superseded' };
    }
    return finalizeReconciledGraph({
        busTracks,
        liveTracks,
        reconciledTrackIds,
        preservedTrackIds,
        removedTrackIds,
        externalPluginActivations,
        isStale,
    });
}
