import { takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import { automationStore, modulationStore } from '#/modules/Automation/stores';
import { sidechainStore } from '#/modules/Routing/stores';
import { tempoMapStore } from '#/modules/Transport/stores';
import { readYeastRack, yeastDeviceIdsInProjectOrder } from '#/modules/Yeast/stores';

import { type ProjectStructureSnapshot } from '../../../../scripts/listening/versionedSdawContract';

export function extractProjectStructureSnapshot(): ProjectStructureSnapshot {
    const tracks = (trackStore.value?.tracks ?? []).map((track) => ({
        id: track.id,
        name: track.name,
        kind: track.kind,
        gain: track.gain,
        pan: track.pan,
        muted: track.muted,
        outputId: track.outputId,
        clips: track.clips.map((clip) => ({
            id: clip.id,
            type: clip.type,
            startBeat: clip.startBeat,
            endBeat: clip.endBeat,
            fadeInBeats: clip.fadeInBeats,
            fadeOutBeats: clip.fadeOutBeats,
            audioBufferId: clip.audioBufferId ?? null,
        })),
        devices: track.devices.map((device) => ({
            id: device.id,
            type: device.type,
            bypassed: device.bypassed,
            parameterValues: Object.fromEntries(
                Object.entries(device.parameterValues).sort(([a], [b]) => a.localeCompare(b))
            ),
        })),
        sends: track.sends.map((send) => ({
            busId: send.busId,
            gain: send.level,
            preFader: send.preFader,
        })),
    }));

    const automationLanes = (automationStore.value?.lanes ?? []).map((lane) => ({
        trackId: lane.trackId,
        parameterId: lane.parameterId,
        enabled: lane.enabled,
        points: lane.points.map((point) => ({ beat: point.beat, value: point.value })),
    }));

    const takeLanesByTrack = new Map<
        string,
        { laneCount: number; compRegions: Array<{ takeId: string; startBeat: number; endBeat: number }> }
    >();
    for (const lane of takeLaneStore.value?.lanes ?? []) {
        const current = takeLanesByTrack.get(lane.trackId) ?? { laneCount: 0, compRegions: [] };
        current.laneCount += 1;
        for (const region of lane.activeCompRegions) {
            current.compRegions.push({
                takeId: region.takeId,
                startBeat: region.startBeat,
                endBeat: region.endBeat,
            });
        }
        takeLanesByTrack.set(lane.trackId, current);
    }
    const takeLanes = Array.from(takeLanesByTrack.entries(), ([trackId, data]) => ({
        trackId,
        laneCount: data.laneCount,
        compRegionCount: data.compRegions.length,
        compRegions: data.compRegions,
    }));

    const tempoEvents = (tempoMapStore.value?.changes ?? []).map((change) => ({
        beat: change.beat,
        bpm: change.tempo,
    }));

    const sidechainRoutes = (sidechainStore.value?.routes ?? []).map((route) => ({
        sourceTrackId: route.sourceTrackId,
        targetTrackId: route.targetTrackId,
        targetDeviceId: route.targetDeviceId,
    }));

    const yeastRacks = yeastDeviceIdsInProjectOrder()
        .slice()
        .sort((a, b) => a.localeCompare(b))
        .map((deviceId) => ({
            deviceId,
            processorTypes: readYeastRack(deviceId).processors.map((processor) => processor.type),
        }));

    const modulations = (modulationStore.value?.modulators ?? []).map((modulator) => ({
        id: modulator.id,
        trackId: modulator.trackId,
        kind: modulator.kind,
        enabled: modulator.enabled,
        mappings: modulator.mappings.map((mapping) => ({
            targetTrackId: mapping.targetTrackId,
            targetDeviceId: mapping.targetDeviceId,
            targetParamId: mapping.targetParamId,
            amount: mapping.amount,
        })),
    }));

    return {
        tracks,
        automationLanes,
        takeLanes,
        tempoEvents,
        sidechainRoutes,
        yeastRacks,
        modulations,
    };
}
