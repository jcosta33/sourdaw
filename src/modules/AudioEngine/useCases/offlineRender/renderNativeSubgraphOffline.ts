import { type Track } from '#/modules/Arrangement/stores';
import { automationStore, modulationStore } from '#/modules/Automation/stores';

import { getAudioDeviceRuntimeSink } from '../../engine/audioDeviceRuntimeSink';
import { projectDeviceForNativeBody } from '../livePlayback/projectDeviceForNativeBody';
import { type LatencyCompensationInput } from '../latencyCompensation/compensation/LatencyCompensationInput';

import { buildNativeSubgraphGraphCommands } from './buildNativeSubgraphGraphCommands';
import { type captureOfflineSubgraphInput, type OfflineSubgraphSource } from './captureOfflineSubgraphInput';
import { captureOfflineSchedulingInput } from './captureOfflineSchedulingInput';
import { collectWiredSidechainDetectorRoutes } from './collectWiredSidechainDetectorRoutes';
import { createScheduleTally } from './createScheduleTally';
import { inspectRenderedPreEdge } from './hasPreEdgeSoundInBuffer';
import { isTrackMutedWithVca } from './isTrackMutedWithVca';
import { nativeEngineHostedStripIds } from './nativeEngineHostedStripIds';
import { nativeProgrammeHeadFrames } from './nativeProgrammeHeadFrames';
import { projectStripTrack, type TargetMixerDisposition } from './projectStripTrack';
import { readNativeOfflineHostedRuntime } from './readNativeOfflineHostedRuntime';
import { readOfflineAdjustmentLayerSnapshot } from './readOfflineAdjustmentLayerSnapshot';
import { renderOfflineWithNativeEngine, type NativeOfflineRenderResult } from './renderOfflineWithNativeEngine';
import { resolveMuteHonoringTrackIds } from './resolveMuteHonoringTrackIds';
import { type OfflineRenderContext } from './resolveRenderContext';
import { resolvePrintReachability } from './resolvePrintReachability';
import { selectOfflineRenderEngine } from './selectOfflineRenderEngine';
import { selectPrintedAutomationLanes } from './selectPrintedAutomationLanes';
import { type OfflineScheduleTally } from './types';

type CapturedSubgraphInput = ReturnType<typeof captureOfflineSubgraphInput>;

type RenderNativeSubgraphOfflineInput = Readonly<{
    targetTrackId: string;
    renderTracks: readonly Track[];
    printTrackIds: readonly string[];
    includeInserts: boolean;
    includeAutomation: boolean;
    includeSends: boolean;
    targetMixer: TargetMixerDisposition;
    includeTargetVca: boolean;
    cropPrintedLatency: boolean | undefined;
    shiftFrames: number;
    source: OfflineSubgraphSource | undefined;
    capturedInput: CapturedSubgraphInput | null;
    latency: LatencyCompensationInput;
    renderContext: OfflineRenderContext;
    baseFrameCount: number;
    historyFrameCount: number;
    outputFrameCount: number;
    sampleRate: number;
    projectTracks: readonly Track[];
    onProgress?: (fraction: number) => void;
    onWarning?: (message: string) => void;
    onScheduled?: (tally: OfflineScheduleTally) => void;
    onRenderedEdge?: (edge: { hasPreEdgeSound: boolean; preEdgeMatchesMicroFadeOut: boolean }) => void;
    abortSignal?: AbortSignal;
}>;

type NativeAutomationLane = ReturnType<typeof selectPrintedAutomationLanes>[number];

function selectNativeSubgraphLanes(input: {
    lanes: readonly NativeAutomationLane[];
    renderTracks: readonly Track[];
    targetTrackId: string;
    includeAutomation: boolean;
    targetMixer: TargetMixerDisposition;
}): NativeAutomationLane[] {
    if (!input.includeAutomation) {
        return input.lanes.filter((lane) => lane.trackId !== input.targetTrackId);
    }
    if (input.targetMixer !== 'keepLive') {
        return [...input.lanes];
    }
    return selectPrintedAutomationLanes({
        lanes: input.lanes,
        memberIds: new Set(input.renderTracks.map((track) => track.id)),
        targetTrackId: input.targetTrackId,
        takeRefs: () => {},
    });
}

function projectNativeSubgraphTracks(input: RenderNativeSubgraphOfflineInput): Track[] {
    return input.renderTracks.map((track) => {
        const isTarget = track.id === input.targetTrackId;
        const projected = projectStripTrack({
            track,
            isTarget,
            includeInserts: input.includeInserts,
            includeAutomation: input.includeAutomation,
            targetMixer: input.targetMixer,
        });
        if (!isTarget || input.includeSends) {
            return projected;
        }
        return { ...projected, sends: [] };
    });
}

function sliceNativeWindow(buffer: AudioBuffer, startFrame: number, length: number): AudioBuffer {
    const output = new AudioBuffer({
        length,
        numberOfChannels: buffer.numberOfChannels,
        sampleRate: buffer.sampleRate,
    });
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
        const source = buffer.getChannelData(channel);
        const copyStart = Math.max(0, startFrame);
        const copyEnd = Math.min(source.length, startFrame + length);
        if (copyEnd <= copyStart) {
            continue;
        }
        output.copyToChannel(source.subarray(copyStart, copyEnd), channel, copyStart - startFrame);
    }
    return output;
}

/**
 * Native subgraph print for freeze and bounce (#9692). Runs the same native
 * engine selection and native programme builder as Mixdown, constrained to the
 * target strip plus the caller's print buses, and shaped by freeze/bounce's
 * mixer, insert and automation rules. Returns `null` whenever native is
 * unavailable, gated off, or declines, so the caller's Web Audio render runs.
 */
export async function renderNativeSubgraphOffline(
    input: RenderNativeSubgraphOfflineInput
): Promise<AudioBuffer | null> {
    if (input.baseFrameCount <= 0 || input.outputFrameCount <= 0) {
        return null;
    }
    const { renderContext, latency, sampleRate } = input;
    const projectPpqEndpoints = renderContext.projectPpqEndpoints;
    const resolveTempoAtBeat = renderContext.resolveTempoAtBeat;
    if (!projectPpqEndpoints || !resolveTempoAtBeat) {
        return null;
    }

    const nativeTracks = projectNativeSubgraphTracks(input);
    const hostedPluginRuntime = readNativeOfflineHostedRuntime(input.capturedInput?.loadedExternalInstanceIds);
    const baseAutomationLanes = input.capturedInput?.scheduling.automationLanes ?? automationStore.value?.lanes ?? [];
    const automationLanes = selectNativeSubgraphLanes({
        lanes: baseAutomationLanes,
        renderTracks: input.renderTracks,
        targetTrackId: input.targetTrackId,
        includeAutomation: input.includeAutomation,
        targetMixer: input.targetMixer,
    });
    let baseScheduling: ReturnType<typeof captureOfflineSchedulingInput>;
    if (input.capturedInput) {
        baseScheduling = input.capturedInput.scheduling;
    } else {
        baseScheduling = captureOfflineSchedulingInput(input.renderTracks, input.source?.project);
    }
    const scheduling = { ...baseScheduling, latency, automationLanes };

    const wiredDetectorRoutes = collectWiredSidechainDetectorRoutes({
        tracks: input.renderTracks,
        routes: latency.routes,
    });
    const sidechainKeySourceIds = resolveMuteHonoringTrackIds(wiredDetectorRoutes);
    const printedTrackIds = new Set([input.targetTrackId, ...input.printTrackIds]);
    const renderTrackIds = new Set(input.renderTracks.map((track) => track.id));
    const contributingTrackIds = resolvePrintReachability({
        tracks: input.renderTracks,
        honorMuted: (trackId) => sidechainKeySourceIds.has(trackId),
        isMuted: (track) => isTrackMutedWithVca(track, input.projectTracks),
        sendsRendered: (trackId) => trackId !== input.targetTrackId || input.includeSends,
        detectorRoutes: wiredDetectorRoutes,
        resolveOutputRoute: (track) => {
            if (printedTrackIds.has(track.id)) {
                return { kind: 'prints' };
            }
            if (renderTrackIds.has(track.outputId)) {
                return { kind: 'strip', trackId: track.outputId };
            }
            return { kind: 'outside-render' };
        },
    });

    // Native's trimmed head leaves the programme's share in the returned PCM,
    // so Mixdown crops `compensationHeadFrameCount` from its front. Doing the
    // same puts timeline zero here, and shifting by `shiftFrames` for a
    // keep-live print leaves the same head delay as the Web Audio print.
    const compensationHeadFrameCount = nativeProgrammeHeadFrames(
        latency,
        nativeEngineHostedStripIds(nativeTracks),
        sampleRate
    );
    const frameCount = input.baseFrameCount + compensationHeadFrameCount;
    const selection = await selectOfflineRenderEngine({
        frameCount,
        renderableTracks: nativeTracks,
        scheduledTracks: nativeTracks,
        gainEnvelopes: scheduling.gainEnvelopes,
        sidechainRoutes: latency.routes,
        modulators: input.capturedInput?.scheduling.modulators ?? modulationStore.value?.modulators ?? [],
        adjustmentLayers: input.capturedInput?.adjustmentLayers ?? readOfflineAdjustmentLayerSnapshot(),
        projectTrackIds: input.projectTracks.map((track) => track.id),
        projectTracks: input.projectTracks,
        hostedPluginRuntime,
    });
    if (selection.engine !== 'native/offline') {
        return null;
    }

    // Built only after the gate admits native: device body projection touches
    // registered native vocabularies and must never run for a Web Audio render.
    const sink = getAudioDeviceRuntimeSink();
    const projectOnly = input.source !== undefined;
    const graphCommands = buildNativeSubgraphGraphCommands({
        renderableTracks: nativeTracks,
        projectTracks: input.projectTracks,
        targetTrackId: input.targetTrackId,
        printTrackIds: input.printTrackIds,
        includeTargetVca: input.includeTargetVca,
        contributingTrackIds,
        honorMutedTrackIds: sidechainKeySourceIds,
        projectDevice: (device) =>
            projectDeviceForNativeBody(device, {
                nativeSampleBankKey: sink.nativeSampleBankKey,
                nativeModAssignments: sink.nativeModAssignments,
                projectNativeDeviceState: (stateInput) => sink.projectNativeDeviceState({ ...stateInput, projectOnly }),
            }),
    });

    const tally = createScheduleTally(latency, input.shiftFrames / sampleRate);
    let result: NativeOfflineRenderResult;
    try {
        result = await renderOfflineWithNativeEngine({
            transport: selection.transport,
            captured: {
                renderContext,
                scheduling,
                loadedExternalInstanceIds: input.capturedInput?.loadedExternalInstanceIds ?? new Set<string>(),
                acquireNativeSampleBank: sink.acquireNativeSampleBank,
            },
            graphCommands,
            sampleRate,
            frameCount,
            durationSeconds: frameCount / sampleRate,
            regionEndSeconds: renderContext.regionEndSeconds,
            // Subgraph strips route straight to the print destination, with no
            // project master fader between them and the file.
            masterGainValue: 1,
            defaultTempo: renderContext.defaultTempo,
            changes: renderContext.changes,
            projectPpqEndpoints,
            resolveTempoAtBeat,
            renderableTracks: nativeTracks,
            projectTracks: input.projectTracks,
            scheduledTracks: nativeTracks,
            contributingTrackIds,
            soloGatedByTrackId: new Map(),
            // Subgraph bakes VCA only into non-target strip multipliers above;
            // gain/pan lane folds keep the web subgraph's unity multiplier.
            vcaMultiplierByTrackId: new Map(nativeTracks.map((track) => [track.id, 1])),
            hostedPluginRuntime,
            printsCompensationHead: true,
            onWarning: input.onWarning,
            onProgress: input.onProgress,
            abortSignal: input.abortSignal,
            onBufferScheduled: (buffer) => {
                tally.scheduledBuffers.push(buffer);
            },
        });
    } catch (error: unknown) {
        if (input.abortSignal?.aborted) {
            throw new Error('Render aborted');
        }
        throw error;
    }

    if (result.outcome !== 'rendered') {
        return null;
    }

    const windowStartInNative = compensationHeadFrameCount + input.historyFrameCount;
    input.onRenderedEdge?.(inspectRenderedPreEdge(result.buffer, windowStartInNative));
    input.onScheduled?.(tally);
    input.onProgress?.(1);
    const headOffsetFrames = input.cropPrintedLatency === true ? 0 : input.shiftFrames;
    return sliceNativeWindow(
        result.buffer,
        windowStartInNative - headOffsetFrames,
        input.outputFrameCount + headOffsetFrames
    );
}
