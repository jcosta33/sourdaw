import { type Track } from '#/modules/Arrangement/stores';
import { sidechainStore } from '#/modules/Routing/stores';

import { getAudioDeviceRuntimeSink } from '../../engine/audioDeviceRuntimeSink';
import { createExportError } from '../../errors/ExportError';
import { type AudioGraphDevice, type AudioGraphScheduleMidiCommand } from '../../models/AudioGraphBackend';
import { type NativeGraphTransport } from '../../repositories/nativeGraph/nativeGraphTransport';
import {
    probeNativeGraphTransport,
    type NativeGraphAvailability,
} from '../../repositories/nativeGraph/probeNativeGraphTransport';
import { type LatencyCompensationInput } from '../latencyCompensation/compensation/LatencyCompensationInput';
import { projectDeviceForNativeBody } from '../livePlayback/projectDeviceForNativeBody';

import { affectsTrack } from './affectsTrack';
import { buildNativeSubgraphGraphCommands } from './buildNativeSubgraphGraphCommands';
import { captureOfflineRenderSessionSource } from './captureOfflineRenderSessionSource';
import { captureOfflineSchedulingInput } from './captureOfflineSchedulingInput';
import { type OfflineSubgraphSource } from './captureOfflineSubgraphInput';
import { type captureSubgraphRenderInput } from './captureSubgraphRenderInput';
import { collectWiredSidechainDetectorRoutes } from './collectWiredSidechainDetectorRoutes';
import { createScheduleTally } from './createScheduleTally';
import { inspectRenderedPreEdge } from './hasPreEdgeSoundInBuffer';
import { isTrackMutedWithVca } from './isTrackMutedWithVca';
import { nativeEngineHostedStripIds } from './nativeEngineHostedStripIds';
import { classifyNativeOfflineHostedDevice, type NativeOfflineHostedRuntime } from './nativeOfflineHostedDevice';
import { nativeProgrammeHeadFrames } from './nativeProgrammeHeadFrames';
import { projectStripTrack, type TargetMixerDisposition } from './projectStripTrack';
import { readNativeOfflineHostedRuntime } from './readNativeOfflineHostedRuntime';
import { readOfflineAdjustmentLayerSnapshot } from './readOfflineAdjustmentLayerSnapshot';
import { refuseUnavailableSavedDetector } from './refuseUnavailableSavedDetector';
import { renderOfflineWithNativeEngine } from './renderOfflineWithNativeEngine';
import { resolveMuteHonoringTrackIds } from './resolveMuteHonoringTrackIds';
import { type NativeProgrammeHooksInput } from './resolveNativeProgrammeHooks';
import { type NativeStripLanePolicy } from './resolveNativeStripLanes';
import { resolvePrintReachability } from './resolvePrintReachability';
import { type OfflineRenderContext } from './resolveRenderContext';
import { resolveSavedOfflineDetectorRoute, type SavedOfflineDetectorRoute } from './resolveSavedOfflineDetectorRoute';
import {
    type OfflineRenderEngineSelection,
    type OfflineRenderGateModulator,
    selectOfflineRenderEngine,
} from './selectOfflineRenderEngine';
import { subgraphAudioTracks } from './subgraphAudioTracks';
import { type OfflineScheduleTally } from './types';

type CapturedSubgraphInput = Awaited<ReturnType<typeof captureSubgraphRenderInput>>['captured'];
type NativeScheduling = NonNullable<Parameters<typeof renderOfflineWithNativeEngine>[0]['captured']>['scheduling'];

type RenderNativeSubgraphOfflineInput = Readonly<{
    targetTrackId: string;
    renderTracks: readonly Track[];
    midiOnlyTrackIds?: readonly string[];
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

type SubgraphContributors = Readonly<{
    contributingTrackIds: ReadonlySet<string>;
    honorMutedTrackIds: ReadonlySet<string>;
}>;

type NativeSubgraphSelection = Extract<OfflineRenderEngineSelection, { engine: 'native/offline' }>;

type ExecuteNativeSubgraphInput = Readonly<{
    input: RenderNativeSubgraphOfflineInput;
    selection: NativeSubgraphSelection;
    engineIncarnation: string;
    hostedRuntime: NativeOfflineHostedRuntime;
    nativeTracks: readonly Track[];
    scheduling: NativeScheduling;
    contributors: SubgraphContributors;
    frameCount: number;
}>;

type NativeSubgraphRenderOutput = Readonly<{ rawBuffer: AudioBuffer; tally: OfflineScheduleTally }>;

function projectNativeSubgraphTrack(
    input: RenderNativeSubgraphOfflineInput,
    track: Track,
    hostedRuntime: NativeOfflineHostedRuntime
): Track {
    const isTarget = track.id === input.targetTrackId;
    const projected = projectStripTrack({
        track,
        isTarget,
        includeInserts: input.includeInserts,
        includeAutomation: input.includeAutomation,
        targetMixer: input.targetMixer,
        keepDevice: (device) => classifyNativeOfflineHostedDevice(device, hostedRuntime) === 'instrument',
    });
    if (!isTarget || input.includeSends) {
        return projected;
    }
    return { ...projected, sends: [] };
}

function buildNativeSubgraphTracks(
    input: RenderNativeSubgraphOfflineInput,
    hostedRuntime: NativeOfflineHostedRuntime
): Track[] {
    return subgraphAudioTracks(input.renderTracks, input.targetTrackId, input.midiOnlyTrackIds).map((track) =>
        projectNativeSubgraphTrack(input, track, hostedRuntime)
    );
}

function buildNativeMidiProgrammeTracks(
    input: RenderNativeSubgraphOfflineInput,
    hostedRuntime: NativeOfflineHostedRuntime
): Track[] | undefined {
    if (!input.midiOnlyTrackIds || input.midiOnlyTrackIds.length === 0) {
        return undefined;
    }
    return input.renderTracks.map((track) => projectNativeSubgraphTrack(input, track, hostedRuntime));
}

function projectNativeSubgraphLatency(
    input: RenderNativeSubgraphOfflineInput,
    nativeTracks: readonly Track[]
): LatencyCompensationInput {
    const projectedTarget = nativeTracks.find((track) => track.id === input.targetTrackId);
    if (!projectedTarget) {
        return input.latency;
    }
    const isolatesTargetOutput =
        input.targetMixer === 'keepLive' || (!input.includeSends && input.printTrackIds.length === 0);
    let replacementTarget: Pick<Track, 'id' | 'devices' | 'sends' | 'outputId'> = {
        ...projectedTarget,
        outputId: 'master',
    };
    if (isolatesTargetOutput) {
        replacementTarget = { ...replacementTarget, sends: [] };
    }
    const nativeTrackIds = new Set(nativeTracks.map((track) => track.id));
    const routes = input.latency.routes.filter(
        (route) => !nativeTrackIds.has(route.sourceTrackId) || nativeTrackIds.has(route.targetTrackId)
    );
    return {
        ...input.latency,
        tracks: input.latency.tracks.map((track) => (track.id === input.targetTrackId ? replacementTarget : track)),
        routes,
    };
}

function resolveSubgraphScheduling(
    input: RenderNativeSubgraphOfflineInput,
    latency: LatencyCompensationInput
): NativeScheduling {
    if (input.capturedInput !== null) {
        return { ...input.capturedInput.scheduling, latency };
    }
    const session = input.source?.session ?? captureOfflineRenderSessionSource();
    const tracks = subgraphAudioTracks(input.renderTracks, input.targetTrackId, input.midiOnlyTrackIds);
    return {
        ...captureOfflineSchedulingInput(tracks, input.source?.project),
        modulators: session.modulators,
        latency,
    };
}

function readSubgraphHostedRuntime(input: RenderNativeSubgraphOfflineInput) {
    if (input.capturedInput === null) {
        return readNativeOfflineHostedRuntime();
    }
    return readNativeOfflineHostedRuntime(input.capturedInput.loadedExternalInstanceIds);
}

function resolveSubgraphContributors(
    input: RenderNativeSubgraphOfflineInput,
    savedDetectorRoute: SavedOfflineDetectorRoute | null | undefined,
    nativeTracks: readonly Track[]
): SubgraphContributors {
    const { latency, targetTrackId, includeSends, projectTracks } = input;
    const renderTracks = subgraphAudioTracks(input.renderTracks, targetTrackId, input.midiOnlyTrackIds);
    const wiredDetectorRoutes = collectWiredSidechainDetectorRoutes({ tracks: renderTracks, routes: latency.routes });
    const resolvedSavedDetector = resolveSavedOfflineDetectorRoute({ savedDetectorRoute, tracks: nativeTracks });
    const detectorRoutes = [...wiredDetectorRoutes];
    if (resolvedSavedDetector !== null) {
        detectorRoutes.push({
            sourceTrackId: resolvedSavedDetector.route.sourceTrackId,
            targetTrackId: resolvedSavedDetector.route.targetTrackId,
            targetDevice: resolvedSavedDetector.targetDevice,
            tap: 'post-fader',
        });
    }
    const honorMutedTrackIds = resolveMuteHonoringTrackIds(detectorRoutes);
    const printedTrackIds = new Set([targetTrackId, ...input.printTrackIds]);
    const renderTrackIds = new Set(renderTracks.map((track) => track.id));
    const contributingTrackIds = resolvePrintReachability({
        tracks: renderTracks,
        honorMuted: (trackId) => honorMutedTrackIds.has(trackId),
        isMuted: (track) => isTrackMutedWithVca(track, projectTracks),
        sendsRendered: (trackId) => trackId !== targetTrackId || includeSends,
        detectorRoutes,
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
    return { contributingTrackIds, honorMutedTrackIds };
}

function automatedSubgraphTrackIds(input: RenderNativeSubgraphOfflineInput): Set<string> {
    const ids = new Set<string>();
    for (const track of subgraphAudioTracks(input.renderTracks, input.targetTrackId, input.midiOnlyTrackIds)) {
        if (track.id !== input.targetTrackId || input.includeAutomation) {
            ids.add(track.id);
        }
    }
    return ids;
}

function isAutomatedMapping(mapping: unknown, automatedIds: ReadonlySet<string>): boolean {
    if (typeof mapping !== 'object' || mapping === null || !('targetTrackId' in mapping)) {
        return false;
    }
    const targetId = Reflect.get(mapping, 'targetTrackId');
    return typeof targetId === 'string' && automatedIds.has(targetId);
}

function selectSubgraphGateModulators(
    input: RenderNativeSubgraphOfflineInput,
    modulators: NativeScheduling['modulators']
): OfflineRenderGateModulator[] {
    const automatedIds = automatedSubgraphTrackIds(input);
    const enabledModulators = modulators.filter((modulator) => modulator.enabled);
    const scopedModulators = enabledModulators.map((modulator) => ({
        name: modulator.name,
        enabled: modulator.enabled,
        mappings: modulator.mappings.filter((mapping) => isAutomatedMapping(mapping, automatedIds)),
    }));
    return scopedModulators.filter((modulator) => modulator.mappings.length > 0);
}

function selectSubgraphGateLayers(input: RenderNativeSubgraphOfflineInput) {
    const layers = input.capturedInput?.adjustmentLayers ?? readOfflineAdjustmentLayerSnapshot();
    const allTrackIds = input.projectTracks.map((track) => track.id);
    const excludesTarget = input.targetMixer === 'keepLive' || !input.includeAutomation;
    const receivingTrackIds = subgraphAudioTracks(input.renderTracks, input.targetTrackId, input.midiOnlyTrackIds)
        .filter((track) => !(track.id === input.targetTrackId && excludesTarget))
        .map((track) => track.id);
    return layers.filter(
        (layer) => layer.enabled && receivingTrackIds.some((trackId) => affectsTrack(layer, trackId, allTrackIds))
    );
}

function projectSubgraphDevice(device: Track['devices'][number], projectOnly: boolean) {
    const sink = getAudioDeviceRuntimeSink();
    return projectDeviceForNativeBody(device, {
        nativeSampleBankKey: sink.nativeSampleBankKey,
        nativeModAssignments: sink.nativeModAssignments,
        projectNativeDeviceState: (stateInput) => sink.projectNativeDeviceState({ ...stateInput, projectOnly }),
    });
}

function projectSubgraphNativeDevices(
    nativeTracks: readonly Track[],
    projectOnly: boolean
): Map<string, AudioGraphDevice> {
    return new Map(
        nativeTracks.flatMap((t) => t.devices.map((d) => [d.id, projectSubgraphDevice(d, projectOnly)] as const))
    );
}

function readSubgraphSavedDetectorRoute(input: RenderNativeSubgraphOfflineInput): SavedOfflineDetectorRoute | null {
    if (input.capturedInput !== null) {
        return input.capturedInput.scheduling.savedDetectorRoute ?? null;
    }
    const source = input.source?.project ?? sidechainStore.value;
    return source?.clapDetectorRoute ?? source?.vst3DetectorRoute ?? null;
}

function buildSubgraphGraphCommands(
    params: Pick<ExecuteNativeSubgraphInput, 'input' | 'nativeTracks' | 'contributors' | 'engineIncarnation'> & {
        savedDetectorRoute: SavedOfflineDetectorRoute | null | undefined;
    }
) {
    const { input, nativeTracks, contributors, savedDetectorRoute, engineIncarnation } = params;
    const projectOnly = input.source !== undefined;
    return buildNativeSubgraphGraphCommands({
        renderableTracks: nativeTracks,
        projectTracks: input.projectTracks,
        targetTrackId: input.targetTrackId,
        printTrackIds: input.printTrackIds,
        includeAutomation: input.includeAutomation,
        targetMixer: input.targetMixer,
        includeTargetVca: input.includeTargetVca,
        contributingTrackIds: contributors.contributingTrackIds,
        honorMutedTrackIds: contributors.honorMutedTrackIds,
        savedDetectorRoute,
        engineIncarnation,
        projectDevice: (device) => projectSubgraphDevice(device, projectOnly),
    });
}

function countScheduledNoteOns(commands: readonly AudioGraphScheduleMidiCommand[]): number {
    let count = 0;
    for (const command of commands) {
        count += command.notes.filter((note) => 'isNoteOn' in note && note.isNoteOn).length;
    }
    return count;
}

function buildSubgraphProgrammeHooks(
    tally: OfflineScheduleTally,
    tallyStartSeconds: number
): NativeProgrammeHooksInput {
    return {
        onBufferScheduled: (buffer, playbacks) => {
            if (playbacks.some((playback) => playback.rawIterEndSec > tallyStartSeconds)) {
                tally.scheduledBuffers.push(buffer);
            }
        },
        onMidiNotesScheduled: (commands) => {
            tally.scheduledNotes += countScheduledNoteOns(commands);
        },
    };
}

function resolveSubgraphStripLanePolicy(input: RenderNativeSubgraphOfflineInput): NativeStripLanePolicy {
    const excludedAllTrackIds = new Set<string>();
    const excludedMixerTrackIds = new Set<string>();
    if (!input.includeAutomation) {
        excludedAllTrackIds.add(input.targetTrackId);
    } else if (input.targetMixer === 'keepLive') {
        excludedMixerTrackIds.add(input.targetTrackId);
    }
    return { excludedAllTrackIds, excludedMixerTrackIds };
}

function refuseUnavailableSubgraphDetector(
    input: RenderNativeSubgraphOfflineInput,
    reason: string,
    hostedRuntime: NativeOfflineHostedRuntime
): void {
    const savedDetectorRoute = readSubgraphSavedDetectorRoute(input);
    if (savedDetectorRoute === null) {
        return;
    }
    const nativeTracks = buildNativeSubgraphTracks(input, hostedRuntime);
    const savedDetector = resolveSavedOfflineDetectorRoute({ savedDetectorRoute, tracks: nativeTracks });
    if (savedDetector === null) {
        return;
    }
    const contributors = resolveSubgraphContributors(input, savedDetectorRoute, nativeTracks);
    if (contributors.contributingTrackIds.has(savedDetector.targetTrack.id)) {
        refuseUnavailableSavedDetector(savedDetector, hostedRuntime.loadedInstanceIds, reason);
    }
}

function resolveSubgraphTransport(selection: NativeSubgraphSelection): {
    transport: NativeGraphTransport;
    receipt?: Extract<NativeGraphAvailability, { available: true }>;
} {
    if ('receipt' in selection) {
        return { transport: selection.receipt.transport, receipt: selection.receipt };
    }
    return { transport: selection.transport };
}

function selectNativeSubgraphEngine(params: {
    input: RenderNativeSubgraphOfflineInput;
    availability: Extract<NativeGraphAvailability, { available: true }>;
    hostedRuntime: NativeOfflineHostedRuntime;
    nativeTracks: readonly Track[];
    projectedLatency: LatencyCompensationInput;
    scheduling: NativeScheduling;
    frameCount: number;
}) {
    const { input, availability, hostedRuntime, nativeTracks, projectedLatency, scheduling, frameCount } = params;
    return selectOfflineRenderEngine(
        {
            frameCount,
            renderableTracks: nativeTracks,
            scheduledTracks: nativeTracks,
            midiProgrammeTracks: buildNativeMidiProgrammeTracks(input, hostedRuntime),
            takeLanes: scheduling.takeLanes,
            gainEnvelopes: scheduling.gainEnvelopes,
            sidechainRoutes: projectedLatency.routes,
            modulators: selectSubgraphGateModulators(input, scheduling.modulators),
            adjustmentLayers: selectSubgraphGateLayers(input),
            projectTrackIds: input.projectTracks.map((track) => track.id),
            projectTracks: input.projectTracks,
            hostedPluginRuntime: hostedRuntime,
        },
        availability
    );
}

type NativeSubgraphExecutionResult =
    | Readonly<{ outcome: 'rendered'; output: NativeSubgraphRenderOutput }>
    | Readonly<{ outcome: 'declined'; reason: string }>;

async function executeNativeSubgraphRender(
    execute: ExecuteNativeSubgraphInput
): Promise<NativeSubgraphExecutionResult> {
    const { input, selection, engineIncarnation, nativeTracks, scheduling, contributors, frameCount } = execute;
    const { renderContext } = input;
    const projectPpqEndpoints = renderContext.projectPpqEndpoints;
    const resolveTempoAtBeat = renderContext.resolveTempoAtBeat;
    if (!resolveTempoAtBeat) {
        return { outcome: 'declined', reason: 'offline tempo resolver is not configured' };
    }
    const graphCommands = buildSubgraphGraphCommands({
        input,
        nativeTracks,
        contributors,
        savedDetectorRoute: scheduling.savedDetectorRoute,
        engineIncarnation,
    });
    const nativeDevices = projectSubgraphNativeDevices(nativeTracks, input.source !== undefined);
    const tally = createScheduleTally(input.latency, input.shiftFrames / input.sampleRate);
    let result: Awaited<ReturnType<typeof renderOfflineWithNativeEngine>>;
    try {
        result = await renderOfflineWithNativeEngine({
            ...resolveSubgraphTransport(selection),
            captured: {
                renderContext,
                scheduling,
                nativeDevices,
                loadedExternalInstanceIds: input.capturedInput?.loadedExternalInstanceIds ?? new Set<string>(),
                acquireNativeSampleBank: getAudioDeviceRuntimeSink().acquireNativeSampleBank,
            },
            graphCommands,
            stripLanePolicy: resolveSubgraphStripLanePolicy(input),
            cancelOnExportFlag: false,
            programmeHooks: buildSubgraphProgrammeHooks(tally, input.historyFrameCount / input.sampleRate),
            sampleRate: input.sampleRate,
            frameCount,
            durationSeconds: Math.max(frameCount, input.baseFrameCount + input.shiftFrames) / input.sampleRate,
            // Subgraph renders omit regionEndSeconds so clips and notes play on into the tail.
            regionEndSeconds: undefined,
            masterGainValue: 1,
            defaultTempo: renderContext.defaultTempo,
            changes: renderContext.changes,
            projectPpqEndpoints,
            resolveTempoAtBeat,
            renderableTracks: nativeTracks,
            midiProgrammeTracks: buildNativeMidiProgrammeTracks(input, execute.hostedRuntime),
            honorMuted: false,
            projectTracks: input.projectTracks,
            scheduledTracks: nativeTracks,
            contributingTrackIds: contributors.contributingTrackIds,
            soloGatedByTrackId: new Map(),
            vcaMultiplierByTrackId: new Map(nativeTracks.map((track) => [track.id, 1])),
            hostedPluginRuntime: execute.hostedRuntime,
            printsCompensationHead: true,
            onWarning: input.onWarning,
            // Progress is dispatched only on delivery below, never before a possible decline.
            abortSignal: input.abortSignal,
        });
    } catch (error: unknown) {
        if (input.abortSignal?.aborted) {
            throw new Error('Render aborted', { cause: error });
        }
        throw error;
    }
    if (result.outcome !== 'rendered') {
        return { outcome: 'declined', reason: result.reason };
    }
    return { outcome: 'rendered', output: { rawBuffer: result.buffer, tally } };
}

function sliceNativeWindow(buffer: AudioBuffer, startFrame: number, length: number): AudioBuffer {
    const options = { length, numberOfChannels: buffer.numberOfChannels, sampleRate: buffer.sampleRate };
    const output = new AudioBuffer(options);
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
        const source = buffer.getChannelData(channel);
        const copyStart = Math.max(0, startFrame);
        const copyEnd = Math.min(source.length, startFrame + length);
        if (copyEnd > copyStart) {
            output.copyToChannel(source.subarray(copyStart, copyEnd), channel, copyStart - startFrame);
        }
    }
    return output;
}

function deliverNativeSubgraphWindow(
    input: RenderNativeSubgraphOfflineInput,
    output: NativeSubgraphRenderOutput,
    compensationHeadFrameCount: number
): AudioBuffer {
    const windowStartInNative = compensationHeadFrameCount + input.historyFrameCount;
    const headOffsetFrames = input.cropPrintedLatency === true ? 0 : input.shiftFrames;
    input.onRenderedEdge?.(inspectRenderedPreEdge(output.rawBuffer, windowStartInNative));
    input.onScheduled?.(output.tally);
    const window = sliceNativeWindow(
        output.rawBuffer,
        windowStartInNative - headOffsetFrames,
        input.outputFrameCount + headOffsetFrames
    );
    input.onProgress?.(1);
    return window;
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
    // Short-circuit before any uncaptured scheduling/PCM copy on browser or absent bridge.
    const availability = await probeNativeGraphTransport();
    const hostedRuntime = readSubgraphHostedRuntime(input);
    if (!availability.available) {
        refuseUnavailableSubgraphDetector(input, availability.reason, hostedRuntime);
        return null;
    }
    const nativeTracks = buildNativeSubgraphTracks(input, hostedRuntime);
    const projectedLatency = projectNativeSubgraphLatency(input, nativeTracks);
    const scheduling = resolveSubgraphScheduling(input, projectedLatency);
    const contributors = resolveSubgraphContributors(input, scheduling.savedDetectorRoute, nativeTracks);
    const activeSavedDetector = resolveSavedOfflineDetectorRoute({
        savedDetectorRoute: scheduling.savedDetectorRoute,
        tracks: nativeTracks,
    });
    const requiresSavedDetector =
        activeSavedDetector !== null && contributors.contributingTrackIds.has(activeSavedDetector.targetTrack.id);
    const headFrames = nativeProgrammeHeadFrames(
        projectedLatency,
        nativeEngineHostedStripIds(nativeTracks),
        input.sampleRate
    );
    const frameCount = input.baseFrameCount + headFrames;
    const selection = await selectNativeSubgraphEngine({
        input,
        availability,
        hostedRuntime,
        nativeTracks,
        projectedLatency,
        scheduling,
        frameCount,
    });
    if (selection.engine !== 'native/offline') {
        if (requiresSavedDetector) {
            refuseUnavailableSavedDetector(activeSavedDetector, hostedRuntime.loadedInstanceIds, selection.reason);
        }
        return null;
    }
    const execution = await executeNativeSubgraphRender({
        input,
        selection,
        engineIncarnation: availability.engineIncarnation ?? '',
        hostedRuntime,
        nativeTracks,
        scheduling,
        contributors,
        frameCount,
    });
    if (execution.outcome !== 'rendered') {
        if (requiresSavedDetector) {
            throw createExportError(
                `Audio export failed for saved ${activeSavedDetector.format} detector route on ` +
                    `"${activeSavedDetector.targetTrack.name}": ${execution.reason}`
            );
        }
        return null;
    }
    return deliverNativeSubgraphWindow(input, execution.output, headFrames);
}
