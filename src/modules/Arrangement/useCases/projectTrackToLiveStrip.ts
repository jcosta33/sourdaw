import {
    engineParameterAdmissionRegistry,
    getSidechainTargetCapability,
    hostsPadOutputs,
    initializeTrackStripFromSnapshot,
    initializeRetiredCrumbsFromSnapshot,
    isMidiTransformDevice,
    reportLatency,
    setTrackGain,
    setTrackPan,
    setTrackVcaMultiplier,
    updateDeviceBypass,
    updateDeviceParam,
} from '#/modules/AudioEngine/useCases';
import { activateExternalPlugin } from '#/modules/PluginHost/useCases';
import { getAllSidechainRoutes, setSend, wireSidechainRoutes } from '#/modules/Routing/useCases';
import { orderDeviceParametersForReplay } from '#/utils/devicePatchPrecedence';
import { hasRoutingCycle } from '#/utils/routingCycle';

import { resolveEligibleDeviceWriteTarget } from '../stores/resolveEligibleDeviceWriteTarget';
import { getTrackEligibility, shouldCreateLiveTrackStrip } from '../stores/trackEligibility';
import { trackStore } from '../stores/trackStore';
import { deriveVcaMultiplier } from '../stores/vcaGroupStore';

import { captureHostedPluginReloadIdentity } from './captureHostedPluginReloadIdentity';
import { compileTrackStripInitializationSnapshot } from './compileTrackStripInitializationSnapshot';
import { hostedPluginProjectIdentity } from './hostedPluginProjectIdentity';
import { applySoloLogic } from './toggleTrackState/applySoloLogic';

import type { Device, Track } from '../stores/trackStore';

type ProjectTrackToLiveStripInput = {
    mode?: 'strip';
    trackId: string;
    deferSidechainWiring?: boolean;
    deferSends?: boolean;
    activateDormantExternalPlugins?: boolean;
    onExternalPluginActivation?: (activation: ReturnType<typeof activateExternalPlugin>, instanceId: string) => void;
};

type ProjectDeviceControlsInput = {
    mode: 'device-controls';
    trackId: string;
    deviceId: string;
    activateDormantExternalPlugins?: boolean;
    onExternalPluginActivation?: ProjectTrackToLiveStripInput['onExternalPluginActivation'];
};

type ProjectRetiredCrumbsInput = { mode: 'retired-crumbs'; trackId: string; token: symbol };

type ProjectTrackSendsInput = {
    mode: 'sends';
    trackId: string;
};

type ProjectTrackSendsResult = { status: 'projected' } | { status: 'rejected'; reason: string };

function hasHostedPluginIdentity(
    device: Device
): device is Device & { externalPluginId: string; externalInstanceId: string } {
    return device.type === 'external-plugin' && !!device.externalPluginId && !!device.externalInstanceId;
}

function readProjectIdForHostedReplay(enabled: boolean, candidates: readonly Device[]): string | undefined {
    if (!enabled || !candidates.some(hasHostedPluginIdentity)) {
        return undefined;
    }
    return hostedPluginProjectIdentity.read();
}

type ReplayDeviceToLiveStripInput = {
    trackId: string;
    device: Device;
    projectId: string | undefined;
    activateDormantExternalPlugins?: boolean;
    onExternalPluginActivation?: ProjectTrackToLiveStripInput['onExternalPluginActivation'];
};

// Callers admit the owning device before replay, either with the whole strip's
// captured devices or the final committed device after a grouped Undo.
function replayDeviceToLiveStrip({
    trackId,
    device,
    projectId,
    activateDormantExternalPlugins = false,
    onExternalPluginActivation,
}: ReplayDeviceToLiveStripInput): void {
    if (activateDormantExternalPlugins && hasHostedPluginIdentity(device)) {
        // Idempotent load + state restore; skips if the instance is already live,
        // so the project-open rebuild and every Play/record rebuild stay cheap.
        // The native engine activates it at its own negotiated rate.
        const reloadIdentity = captureHostedPluginReloadIdentity(projectId, trackId, device);
        const activation = activateExternalPlugin({
            pluginId: device.externalPluginId,
            portableId: device.externalPluginPortableId,
            pluginName: device.name,
            instanceId: device.externalInstanceId,
            stateChunk: device.externalStateChunk,
            reloadIdentity,
            onLatencyMs: (latencyMs) => reportLatency(device.id, latencyMs),
        });
        onExternalPluginActivation?.(activation, device.externalInstanceId);
    }
    const parameterValues = engineParameterAdmissionRegistry.resolve(device);
    for (const [parameterId, value] of orderDeviceParametersForReplay(device.type, parameterValues)) {
        if (typeof value === 'number') {
            updateDeviceParam(trackId, device.id, parameterId, value);
        }
    }
    updateDeviceBypass(trackId, device.id, device.bypassed);
}

type TrackOwners = ReadonlyMap<string, Track | null>;

function indexTrackOwners(tracks: readonly Track[]): TrackOwners {
    const owners = new Map<string, Track | null>();
    for (const track of tracks) {
        owners.set(track.id, owners.has(track.id) ? null : track);
    }
    return owners;
}

function acceptsRoutingEndpoint(owners: TrackOwners, targetId: string): boolean {
    const target = owners.get(targetId);
    if (target === undefined) {
        return true;
    }
    return target ? getTrackEligibility(target.kind).acceptsRoutingEndpoint : false;
}

function replayTrackSends(track: Track, owners: TrackOwners): void {
    for (const send of track.sends) {
        if (acceptsRoutingEndpoint(owners, send.busId)) {
            setSend(track.id, send.busId, send.level, send.preFader);
        }
    }
}

function hasPersistedLiveRoutingCycle(tracks: readonly Track[], owners: TrackOwners): boolean {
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
            // These output ids address engine terminals, even if a project row
            // happens to share their name. Dormant rows never replay their edges.
            outputId:
                track.outputId !== 'master' &&
                track.outputId !== 'hw_out' &&
                acceptsRoutingEndpoint(owners, track.outputId)
                    ? track.outputId
                    : undefined,
            sends: track.sends.filter((send) => acceptsRoutingEndpoint(owners, send.busId)),
        })),
        // The engine drops orphan and unsupported detector targets. Their saved
        // metadata is retained, but it contributes no replayed sidechain edge.
        sidechainRoutes: getAllSidechainRoutes().filter(
            (route) =>
                liveIds.has(route.sourceTrackId) &&
                sidechainTargets.get(route.targetTrackId)?.has(route.targetDeviceId) === true
        ),
    });
}

type ProjectionInput =
    ProjectTrackToLiveStripInput | ProjectDeviceControlsInput | ProjectTrackSendsInput | ProjectRetiredCrumbsInput;
function retiredRefusal(
    input: ProjectionInput,
    reason: string,
    disposition: 'retry' | 'discarded' = 'discarded'
): ReturnType<typeof initializeRetiredCrumbsFromSnapshot> | undefined {
    if (input.mode !== 'retired-crumbs') {
        return undefined;
    }
    return {
        status: disposition,
        graph: { acceptance: 'rejected', application: 'not-applied', reason },
    };
}
function routingRefusal(
    input: ProjectionInput,
    reason: string
):
    | ProjectTrackSendsResult
    | ReturnType<typeof initializeRetiredCrumbsFromSnapshot>
    | ReturnType<typeof initializeTrackStripFromSnapshot> {
    if (input.mode === 'sends') {
        return { status: 'rejected', reason };
    }
    return retiredRefusal(input, reason) ?? { acceptance: 'rejected', application: 'not-applied', reason };
}

function hasUniqueEligibleDeviceOwners(track: Track, audioDevices: readonly Device[]): boolean {
    return audioDevices.every((device) => {
        const target = resolveEligibleDeviceWriteTarget(device.id);
        return target.status === 'eligible' && target.trackId === track.id && target.deviceId === device.id;
    });
}

export function projectTrackToLiveStrip(input: ProjectTrackSendsInput): ProjectTrackSendsResult;
export function projectTrackToLiveStrip(input: ProjectDeviceControlsInput): void;
export function projectTrackToLiveStrip(
    input: ProjectRetiredCrumbsInput
): ReturnType<typeof initializeRetiredCrumbsFromSnapshot>;
export function projectTrackToLiveStrip(
    input: ProjectTrackToLiveStripInput
): ReturnType<typeof initializeTrackStripFromSnapshot> | undefined;
export function projectTrackToLiveStrip(
    input:
        ProjectTrackToLiveStripInput | ProjectDeviceControlsInput | ProjectTrackSendsInput | ProjectRetiredCrumbsInput
):
    | ReturnType<typeof initializeTrackStripFromSnapshot>
    | ReturnType<typeof initializeRetiredCrumbsFromSnapshot>
    | ProjectTrackSendsResult
    | undefined {
    const { trackId } = input;
    const tracks = trackStore.value?.tracks;
    if (!tracks) {
        if (input.mode === 'sends') {
            return { status: 'rejected', reason: 'Project tracks are unavailable' };
        }
        return retiredRefusal(input, 'Project tracks are unavailable', 'retry');
    }
    const owners = indexTrackOwners(tracks);
    const track = owners.get(trackId);
    if (!track || !shouldCreateLiveTrackStrip(track, hostsPadOutputs)) {
        if (input.mode === 'sends') {
            return { status: 'rejected', reason: `Track ${trackId} has no unique eligible routing owner` };
        }
        return retiredRefusal(input, 'Track has no unique eligible owner');
    }
    // Check the complete admitted relation before the first strip can publish
    // an output, and again before sends-only replay. Stored snapshots can carry
    // cycles that the output/send/sidechain mutation guards would reject.
    if (input.mode !== 'device-controls' && hasPersistedLiveRoutingCycle(tracks, owners)) {
        const reason = 'Persisted live routing contains a routing cycle';
        return routingRefusal(input, reason);
    }
    if (input.mode === 'sends') {
        replayTrackSends(track, owners);
        return { status: 'projected' };
    }
    if (input.mode === 'device-controls') {
        const { activateDormantExternalPlugins = false, onExternalPluginActivation } = input;
        const target = resolveEligibleDeviceWriteTarget(input.deviceId);
        const device = track.devices.find((candidate) => candidate.id === input.deviceId);
        if (
            target.status !== 'eligible' ||
            target.trackId !== track.id ||
            target.deviceId !== input.deviceId ||
            !device
        ) {
            return undefined;
        }
        const projectId = readProjectIdForHostedReplay(activateDormantExternalPlugins, [device]);
        replayDeviceToLiveStrip({
            trackId,
            device,
            projectId,
            activateDormantExternalPlugins,
            onExternalPluginActivation,
        });
        return undefined;
    }
    const audioDevices = track.devices.filter((device) => !isMidiTransformDevice(device.type));
    if (!hasUniqueEligibleDeviceOwners(track, audioDevices)) {
        return retiredRefusal(input, 'Device has no unique eligible owner');
    }
    if (!acceptsRoutingEndpoint(owners, track.outputId)) {
        return retiredRefusal(input, 'Output is ineligible');
    }
    const snapshot = compileTrackStripInitializationSnapshot(track, tracks);
    if (!snapshot) {
        return retiredRefusal(input, 'Strip snapshot is unavailable');
    }
    if (input.mode === 'retired-crumbs') {
        const initialization = initializeRetiredCrumbsFromSnapshot(snapshot, input.token);
        if (initialization.status !== 'rehydrated') {
            return initialization;
        }
        for (const device of audioDevices.filter((candidate) => initialization.deviceIds.includes(candidate.id))) {
            replayDeviceToLiveStrip({ trackId, device, projectId: undefined });
        }
        return initialization;
    }

    const {
        activateDormantExternalPlugins = false,
        onExternalPluginActivation,
        deferSidechainWiring = false,
        deferSends = false,
    } = input;
    const projectId = readProjectIdForHostedReplay(activateDormantExternalPlugins, audioDevices);
    const initialization = initializeTrackStripFromSnapshot(snapshot);
    if (initialization.acceptance === 'rejected' || initialization.application === 'needs-reconcile') {
        return initialization;
    }

    setTrackGain(track.id, track.gain);
    setTrackVcaMultiplier(track.id, deriveVcaMultiplier({ vcaGroupId: track.vcaGroupId, tracks }));
    setTrackPan(track.id, track.pan);
    applySoloLogic({ trackId: track.id });

    for (const device of audioDevices) {
        replayDeviceToLiveStrip({
            trackId: track.id,
            device,
            projectId,
            activateDormantExternalPlugins,
            onExternalPluginActivation,
        });
    }

    if (!deferSends) {
        replayTrackSends(track, owners);
    }
    if (!deferSidechainWiring) {
        wireSidechainRoutes();
    }
    return initialization;
}
