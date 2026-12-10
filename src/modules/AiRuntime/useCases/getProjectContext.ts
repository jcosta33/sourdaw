import {
    adjustmentLayerStore,
    clipSelectionStore,
    markerStore,
    trackStore,
    vcaGroupStore,
} from '#/modules/Arrangement/stores';
import {
    getAlternativeClips,
    getGlueEligibleClipPairs,
    getPlatformPlugins,
    getPluginById,
} from '#/modules/Arrangement/useCases';
import { isDrumDevice } from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { getAutomationLaneCeiling, isLinearGainAutomationLane } from '#/modules/Automation/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import { midiStore } from '#/modules/MIDI/stores';
import { projectStore } from '#/modules/Project/stores';
import { getCanonicalTrackRole } from '#/modules/Project/useCases';
import { sidechainStore } from '#/modules/Routing/stores';
import { DEFAULT_TEMPO_BPM, timeSignatureMapStore, transportStore } from '#/modules/Transport/stores';
import { workspaceStore } from '#/modules/WorkspaceShell/stores';
import { gainLaneLevelLaw, toLevelDb } from '#/utils/audioLevelLaw';
import { MIN_CLIP_LOOP_LENGTH_BEATS, projectClipLoopExpansion } from '#/utils/clipLoopProjection';

import { AiProposalInvalidatedError } from '../errors/AiProposalInvalidatedError';
import { PROJECT_CONTEXT_LEVEL_LAW, type ProjectContext } from '../models/ProjectContext';
import { projectDeviceDescriptorParameters } from '../transformers/projectDeviceDescriptorParameters';

/**
 * The decibel window a gain automation lane draws inside.
 *
 * Empty for every other lane: a pan position or a filter cutoff measures
 * something decibels do not describe, and advertising a window there would
 * invite a request in the wrong unit.
 */
function gainLaneDbRange(lane: {
    parameterId: string;
    minValue: number;
    maxValue: number;
    clipId?: string;
}): { minValueDb: number; maxValueDb: number } | Record<string, never> {
    if (!isLinearGainAutomationLane(lane)) {
        return {};
    }
    const law = gainLaneLevelLaw({ minValue: lane.minValue, maxValue: getAutomationLaneCeiling(lane) });
    return { minValueDb: law.floorDb, maxValueDb: law.ceilingDb };
}

export type {
    ProjectContext,
    ProjectContextAdjustmentLayer,
    ProjectContextAdjustmentRegion,
    ProjectContextAvailableDeviceType,
    ProjectContextAutomationLane,
    ProjectContextAutomationPoint,
    ProjectContextClip,
    ProjectContextDevice,
    ProjectContextDeviceParameter,
    ProjectContextSend,
    ProjectContextSection,
    ProjectContextSidechainRoute,
    ProjectContextTimeSignatureChange,
    ProjectContextTrack,
    ProjectContextVcaGroup,
} from '../models/ProjectContext';

// §92.2 — Memoize the context by the identity of the backing store
// values. Stores use immutable replacement (.set(new object)), so
// reference equality is enough: if all stores have the same identity as
// the last call, we can return the cached context without rebuilding
// the entire track/clip/device graph for the AI chat pipeline.
const contextCache: {
    track: unknown;
    adjustmentLayer: unknown;
    automation: unknown;
    transport: unknown;
    timeSignatureMap: unknown;
    workspace: unknown;
    selection: unknown;
    midi: unknown;
    sidechain: unknown;
    marker: unknown;
    vca: unknown;
    project: unknown;
    glueEligibilitySignature: string;
    context: ProjectContext | null;
} = {
    track: null,
    adjustmentLayer: null,
    automation: null,
    transport: null,
    timeSignatureMap: null,
    workspace: null,
    selection: null,
    midi: null,
    sidechain: null,
    marker: null,
    vca: null,
    project: null,
    glueEligibilitySignature: '',
    context: null,
};

function readRecordingLeadIn(transportState: typeof transportStore.value) {
    return {
        countInEnabled: transportState?.countInEnabled ?? false,
        preRollEnabled: transportState?.preRollEnabled ?? false,
    };
}

/** The meter the project starts in and every change the time-signature map holds after it. */
function readProjectMeter(
    transportState: typeof transportStore.value,
    timeSignatureMapState: typeof timeSignatureMapStore.value
): Pick<ProjectContext, 'timeSignature' | 'timeSignatureChanges'> {
    return {
        timeSignature: [transportState?.timeSignatureNumerator ?? 4, transportState?.timeSignatureDenominator ?? 4],
        timeSignatureChanges: (timeSignatureMapState?.changes ?? []).map(({ beat, numerator, denominator }) => ({
            beat,
            numerator,
            denominator,
        })),
    };
}

export function getProjectContext(): ProjectContext {
    if (agentProjectRepairStateStore.value) {
        throw new AiProposalInvalidatedError(
            'The project contains unresolved collaborative state. Repair it before requesting model context.'
        );
    }
    const trackState = trackStore.value;
    const adjustmentLayerState = adjustmentLayerStore.value;
    const automationState = automationStore.value;
    const transportState = transportStore.value;
    const timeSignatureMapState = timeSignatureMapStore.value;
    const workspaceState = workspaceStore.value;
    const selectionState = clipSelectionStore.value;
    // Read once per call instead of once per clip (§92.1). For a 100-track
    // project at ~20 clips each that's 2000 store dereferences → 1.
    const midiState = midiStore.value;
    const sidechainState = sidechainStore.value;
    const markerState = markerStore.value;
    const vcaState = vcaGroupStore.value;
    const projectState = projectStore.value;
    const notesByClipId = midiState?.notesByClipId;
    const glueEligibleClipPairs = getGlueEligibleClipPairs();
    const glueEligibilitySignature = JSON.stringify(glueEligibleClipPairs);

    if (
        contextCache.context !== null &&
        contextCache.track === trackState &&
        contextCache.adjustmentLayer === adjustmentLayerState &&
        contextCache.automation === automationState &&
        contextCache.transport === transportState &&
        contextCache.timeSignatureMap === timeSignatureMapState &&
        contextCache.workspace === workspaceState &&
        contextCache.selection === selectionState &&
        contextCache.midi === midiState &&
        contextCache.sidechain === sidechainState &&
        contextCache.marker === markerState &&
        contextCache.vca === vcaState &&
        contextCache.project === projectState &&
        contextCache.glueEligibilitySignature === glueEligibilitySignature
    ) {
        return contextCache.context;
    }

    const selectedTrackId = trackState?.selectedTrackId ?? null;
    const selectedClipId = selectionState?.selectedClipId ?? null;
    const selectedClipIds = selectionState?.selectedClipIds ?? [];

    const built: ProjectContext = {
        ...(projectState ? { productionBrief: structuredClone(projectState.productionBrief) } : {}),
        tempo: transportState?.tempo ?? DEFAULT_TEMPO_BPM,
        ...readProjectMeter(transportState, timeSignatureMapState),
        isPlaying: transportState?.isPlaying ?? false,
        isRecording: transportState?.isRecording ?? false,
        isLooping: transportState?.isLooping ?? false,
        loopStart: transportState?.loopStart ?? 0,
        loopEnd: transportState?.loopEnd ?? 0,
        punchInEnabled: transportState?.punchInEnabled ?? false,
        punchInBeat: transportState?.punchInBeat ?? 0,
        punchOutBeat: transportState?.punchOutBeat ?? 16,
        metronomeEnabled: transportState?.metronomeEnabled ?? false,
        ...readRecordingLeadIn(transportState),
        metronomeVolume: transportState?.metronomeVolume ?? 0.5,
        metronomeVolumeDb: toLevelDb(transportState?.metronomeVolume ?? 0.5),
        masterGain: (transportState?.masterGain ?? 80) / 100,
        masterGainDb: toLevelDb((transportState?.masterGain ?? 80) / 100),
        levelLaw: PROJECT_CONTEXT_LEVEL_LAW,
        availableDeviceTypes: getPlatformPlugins().map((plugin) => ({
            id: plugin.id,
            name: plugin.name,
            parameters: projectDeviceDescriptorParameters(plugin.parameters),
        })),
        adjustmentLayers: (adjustmentLayerState?.layers ?? []).map((layer) => ({
            id: layer.id,
            name: layer.name,
            effectType: layer.effectType,
            parameters: layer.parameters.map((parameter) => ({ ...parameter })),
            affectedTrackIds: [...layer.affectedTrackIds],
            insertionIndex: layer.insertionIndex,
            regions: layer.regions.map((region) => ({ ...region })),
            enabled: layer.enabled,
            mix: layer.mix,
            color: layer.color,
        })),
        automationLanes: (automationState?.lanes ?? []).map((lane) => ({
            ...gainLaneDbRange(lane),
            id: lane.id,
            trackId: lane.trackId,
            ...(lane.clipId === undefined ? {} : { clipId: lane.clipId }),
            parameterId: lane.parameterId,
            name: lane.parameterName,
            enabled: lane.enabled,
            ...(lane.linkedLaneId === undefined ? {} : { linkedLaneId: lane.linkedLaneId }),
            ...(lane.linkScale === undefined ? {} : { linkScale: lane.linkScale }),
            minValue: lane.minValue,
            declaredMaxValue: lane.maxValue,
            // The ceiling the lane really has, not the scalar it stores: a gain
            // lane written before the fader gained its `+6 dB` of headroom still
            // records `1`. This is the single place the projection carries it,
            // so every reader of the context — the bridge's `addAutomationPoint`
            // bound check, its scale-is-a-no-op test, and the prompt scopes —
            // judges an old project by the same ceiling as a new one without
            // re-deriving it. Deriving it here rather than at each reader is
            // what keeps them from drifting apart.
            maxValue: getAutomationLaneCeiling(lane),
            points: lane.points.map((point) => ({
                beat: point.beat,
                value: point.value,
                curve: point.curve,
                tension: point.tension,
                ...(point.stairSteps === undefined ? {} : { stairSteps: point.stairSteps }),
                ...(point.cp1 === undefined ? {} : { cp1: { ...point.cp1 } }),
                ...(point.cp2 === undefined ? {} : { cp2: { ...point.cp2 } }),
            })),
        })),
        sidechainRoutes: (sidechainState?.routes ?? []).map((route) => ({
            id: route.id,
            sourceTrackId: route.sourceTrackId,
            targetTrackId: route.targetTrackId,
            targetDeviceId: route.targetDeviceId,
            targetParameterId: route.targetParameterId,
            gain: route.gain,
        })),
        sections: (markerState?.sections ?? []).map((section) => ({
            id: section.id,
            name: section.name,
            startBeat: section.startBeat,
            endBeat: section.endBeat,
        })),
        markers: (markerState?.markers ?? []).map((marker) => ({
            id: marker.id,
            name: marker.name,
            beat: marker.beat,
        })),
        vcaGroups: (vcaState?.groups ?? []).map((group) => ({
            id: group.id,
            name: group.name,
            gain: group.gain,
            gainDb: toLevelDb(group.gain),
            muted: group.muted,
            trackIds: [...group.trackIds],
        })),
        tracks: (trackState?.tracks ?? []).map((time) => ({
            id: time.id,
            name: time.name,
            kind: time.kind,
            canonicalRole: getCanonicalTrackRole({
                track: time,
                trackRoles: projectState?.productionBrief.trackRoles,
                notesByClipId,
            }),
            muted: time.muted,
            soloed: time.soloed,
            soloSafe: time.soloSafe,
            armed: time.armed,
            frozen: time.frozen,
            gain: time.gain,
            gainDb: toLevelDb(time.gain),
            pan: time.pan,
            automationMode: time.automationMode,
            vcaGroupId: time.vcaGroupId ?? null,
            outputId: time.outputId,
            clipCount: time.clips.length,
            alternativeClipIds: time.alternatives.flatMap((alternative) =>
                getAlternativeClips(time, alternative).map((clip) => clip.id)
            ),
            deviceCount: time.devices.length,
            clips: time.clips.map((context) => ({
                id: context.id,
                name: context.name,
                type: context.type,
                startBeat: context.startBeat,
                endBeat: context.endBeat,
                gain: context.gain,
                gainDb: context.gain === undefined ? undefined : toLevelDb(context.gain),
                locked: context.locked,
                muted: context.muted,
                color: context.color,
                fadeInBeats: context.fadeInBeats,
                fadeOutBeats: context.fadeOutBeats,
                loopEnabled: context.loopEnabled ?? false,
                loopLength: context.loopLength,
                loopOriginBeat: context.loopOriginBeat,
                midiOffsetBeats: context.midiOffsetBeats ?? 0,
                minimumLoopLengthBeats: projectClipLoopExpansion({
                    clipDurationBeats: context.endBeat - context.startBeat,
                    configuredLoopLengthBeats: MIN_CLIP_LOOP_LENGTH_BEATS,
                    loopEnabled: true,
                }).loopLengthBeats,
                noteCount: context.type === 'midi' ? (notesByClipId?.[context.id]?.length ?? 0) : 0,
            })),
            devices: time.devices.map((data) => {
                const descriptor = getPluginById(data.type);
                const parameters = projectDeviceDescriptorParameters(
                    descriptor?.parameters ?? [],
                    data.parameterValues
                );
                if (isDrumDevice(data.type) && !Object.hasOwn(data.parameterValues, 'level')) {
                    // Old kits sound at the declared unity default, while the
                    // command must still guard and undo the field's absence.
                    parameters.push(
                        ...projectDeviceDescriptorParameters(
                            descriptor?.parameters.filter((parameter) => parameter.id === 'level') ?? []
                        ).map((parameter) => ({ ...parameter, valuePresent: false }))
                    );
                }
                return {
                    id: data.id,
                    name: data.name,
                    type: data.type,
                    bypassed: data.bypassed,
                    parameters,
                };
            }),
            sends: time.sends.map((send) => ({
                busId: send.busId,
                level: send.level,
                levelDb: toLevelDb(send.level),
                preFader: send.preFader,
            })),
        })),
        selectedTrackId,
        selectedClipId,
        selectedClipIds,
        glueEligibleClipPairs,
        activeView: workspaceState?.mode ?? 'arrange',
        playheadPosition: transportState?.playheadPosition ?? 0,
    };

    contextCache.track = trackState;
    contextCache.adjustmentLayer = adjustmentLayerState;
    contextCache.automation = automationState;
    contextCache.transport = transportState;
    contextCache.timeSignatureMap = timeSignatureMapState;
    contextCache.workspace = workspaceState;
    contextCache.selection = selectionState;
    contextCache.midi = midiState;
    contextCache.sidechain = sidechainState;
    contextCache.marker = markerState;
    contextCache.vca = vcaState;
    contextCache.project = projectState;
    contextCache.glueEligibilitySignature = glueEligibilitySignature;
    contextCache.context = built;
    return built;
}
