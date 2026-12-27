import { audioBufferCache } from '#/modules/AudioEngine/stores';
import {
    captureOfflineRenderProjectSource,
    captureOfflineRenderRuntimeInput,
    getAudioContext,
} from '#/modules/AudioEngine/useCases';
import { valuesEqual } from '#/utils/structuralEquality';

import { type Track } from '../../models/Track';
import { collectTracksClipBufferIds } from '../timeOperations/collectTracksClipBufferIds';

type ProjectTakeLanes = ReturnType<typeof captureOfflineRenderProjectSource>['takeLanes'];

function captureRuntimeFacts(currentTracks: readonly Track[], renderTracks: readonly Track[]) {
    const runtime = captureOfflineRenderRuntimeInput(currentTracks);
    const renderDeviceIds = new Set(renderTracks.flatMap((row) => row.devices.map((device) => device.id)));
    return {
        sampleRate: getAudioContext().sampleRate,
        // `scheduleGrainMs` is a runtime-only transport field omitted by `transportStore`'s `toCrdt`.
        scheduleGrainMs: captureOfflineRenderProjectSource().transport?.scheduleGrainMs,
        latency: [...runtime.deviceLatencyMs],
        calibration: Array.from(runtime.calibrationByDevice).filter(([id]) => renderDeviceIds.has(id)),
        loadedPlugins: [...runtime.loadedExternalInstanceIds].toSorted(),
        externalParameters: runtime.externalPluginParameters,
    };
}

function captureMaterialFacts(sourceTracks: Track[]) {
    const bufferIds = new Set(collectTracksClipBufferIds(sourceTracks));
    for (const row of sourceTracks) {
        if (row.freezeState.status === 'frozen' && row.freezeState.frozenBufferId) {
            bufferIds.add(row.freezeState.frozenBufferId);
        }
    }
    return Array.from(bufferIds, (id) => {
        const buffer = audioBufferCache.get(id);
        return {
            id,
            buffer,
            publication: buffer ? audioBufferCache.readRuntimeMaterialPublication(id, buffer) : undefined,
        };
    });
}

function matchesCapturedMaterials(materials: ReturnType<typeof captureMaterialFacts>): boolean {
    return materials.every(
        ({ id, buffer, publication }) =>
            audioBufferCache.get(id) === buffer &&
            (!buffer || audioBufferCache.readRuntimeMaterialPublication(id, buffer) === publication)
    );
}

function collectSourceClipIds(sourceTracks: Track[], lanes: ProjectTakeLanes): Set<string> {
    const clipIds = new Set(sourceTracks.flatMap((row) => row.clips.map((clip) => clip.id)));
    for (const lane of lanes?.lanes ?? []) {
        if (sourceTracks.some((row) => row.id === lane.trackId)) {
            for (const take of lane.takes) {
                clipIds.add(take.clipId);
            }
        }
    }
    return clipIds;
}

/** Captures clip IDs, non-CRDT runtime facts, and decoded material stamps for a bounce subgraph. */
export function captureBounceSourceWitnessFacts(input: {
    tracks: readonly Track[];
    renderTracks: readonly Track[];
    sourceTracks: Track[];
    takeLanes: ProjectTakeLanes;
}): {
    clipIds: Set<string>;
    runtimeMatches: (tracks: readonly Track[]) => boolean;
} {
    const clipIds = collectSourceClipIds(input.sourceTracks, input.takeLanes);
    const runtime = captureRuntimeFacts(input.tracks, input.renderTracks);
    const materials = captureMaterialFacts(input.sourceTracks);
    return {
        clipIds,
        runtimeMatches: (tracks) =>
            valuesEqual(captureRuntimeFacts(tracks, input.renderTracks), runtime) &&
            matchesCapturedMaterials(materials),
    };
}
