import { adjustmentLayerStore } from '#/modules/Arrangement/stores';

import { createExportError } from '../../errors/ExportError';

import { type captureOfflineRenderInput } from './captureOfflineRenderInput';
import { nativeEngineHostedStripIds } from './nativeEngineHostedStripIds';
import { type NativeOfflineHostedRuntime } from './nativeOfflineHostedDevice';
import { nativeProgrammeHeadFrames } from './nativeProgrammeHeadFrames';
import { readNativeOfflineHostedRuntime } from './readNativeOfflineHostedRuntime';
import { refuseUnavailableSavedDetector } from './refuseUnavailableSavedDetector';
import { renderOfflineWithNativeEngine } from './renderOfflineWithNativeEngine';
import { type resolveOfflineMixPlan } from './resolveOfflineMixPlan';
import { resolveSavedOfflineDetectorRoute } from './resolveSavedOfflineDetectorRoute';
import { type OfflineRenderEngineSelection, selectOfflineRenderEngine } from './selectOfflineRenderEngine';
import { type OfflineRenderOptions } from './types';

/**
 * What the native engine printed, and how many frames of its programme's own
 * compensation sit ahead of the requested window. The engine has already
 * dropped the depth it holds the master to.
 */
export type NativeOfflineRender = {
    buffer: AudioBuffer;
    compensationHeadFrameCount: number;
    /** The native render filled only the export's output window already. */
    cropped?: boolean;
};

/**
 * The native render's own printed head. Its programme delays the master by less than
 * the Web Audio render does, because the engine holds part of the session
 * depth itself and trims that part on its side, so a printed head here is
 * the programme's share alone.
 */
function resolveNativeHeadFrames(
    input: ReturnType<typeof captureOfflineRenderInput>,
    plan: ReturnType<typeof resolveOfflineMixPlan>
) {
    if (!plan.printsCompensationHead) {
        return 0;
    }
    const hostedStripIds = nativeEngineHostedStripIds(plan.allRenderableTracks);
    return nativeProgrammeHeadFrames(input.scheduling.latency, hostedStripIds, input.sampleRate);
}

function resolveNativeSpan(
    input: ReturnType<typeof captureOfflineRenderInput>,
    plan: ReturnType<typeof resolveOfflineMixPlan>
) {
    const { sampleRate } = input;
    const compensationHeadFrameCount = resolveNativeHeadFrames(input, plan);
    const frameCount =
        plan.frameCount - plan.compensationHeadFrameCount - plan.dynamicsWarmupFrameCount + compensationHeadFrameCount;
    const durationSeconds =
        frameCount === plan.frameCount ? plan.renderContext.durationSeconds : frameCount / sampleRate;
    return { frameCount, durationSeconds, compensationHeadFrameCount };
}

async function selectMixEngine(
    input: ReturnType<typeof captureOfflineRenderInput>,
    plan: ReturnType<typeof resolveOfflineMixPlan>,
    frameCount: number,
    hostedPluginRuntime: NativeOfflineHostedRuntime
): Promise<OfflineRenderEngineSelection> {
    const projectTracks = plan.renderContext.tracks?.tracks;
    return selectOfflineRenderEngine({
        frameCount,
        renderableTracks: plan.allRenderableTracks,
        scheduledTracks: plan.scheduledTracks,
        takeLanes: input.scheduling.takeLanes,
        gainEnvelopes: input.scheduling.gainEnvelopes,
        sidechainRoutes: input.scheduling.latency.routes,
        modulators: input.scheduling.modulators,
        adjustmentLayers: adjustmentLayerStore.value?.layers ?? [],
        projectTrackIds: (projectTracks ?? plan.allRenderableTracks).map((track) => track.id),
        projectTracks,
        hostedPluginRuntime,
    });
}

export async function tryNativeOfflineRender(
    input: ReturnType<typeof captureOfflineRenderInput>,
    plan: ReturnType<typeof resolveOfflineMixPlan>,
    { onWarning, onProgress, abortSignal }: Pick<OfflineRenderOptions, 'onWarning' | 'onProgress' | 'abortSignal'>
): Promise<NativeOfflineRender | null> {
    const { frameCount, durationSeconds, compensationHeadFrameCount } = resolveNativeSpan(input, plan);
    const hostedPluginRuntime = readNativeOfflineHostedRuntime(input.loadedExternalInstanceIds);
    const activeSavedDetector = resolveSavedOfflineDetectorRoute({
        savedDetectorRoute: input.scheduling.savedDetectorRoute,
        tracks: plan.allRenderableTracks,
    });
    const requiresSavedDetector =
        activeSavedDetector !== null && plan.contributingTrackIds.has(activeSavedDetector.targetTrack.id);
    const selection = await selectMixEngine(input, plan, frameCount, hostedPluginRuntime);
    if (selection.engine !== 'native/offline') {
        if (requiresSavedDetector) {
            refuseUnavailableSavedDetector(
                activeSavedDetector,
                hostedPluginRuntime.loadedInstanceIds,
                selection.reason
            );
        }
        if (selection.degraded) {
            onWarning?.(`Desktop export fell back to the Web Audio renderer: ${selection.reason}`);
        }
        return null;
    }

    const { renderContext } = plan;
    const native = await renderOfflineWithNativeEngine({
        transport: 'receipt' in selection ? selection.receipt.transport : selection.transport,
        receipt: 'receipt' in selection ? selection.receipt : undefined,
        captured: input,
        sampleRate: input.sampleRate,
        frameCount,
        durationSeconds,
        regionEndSeconds: renderContext.regionEndSeconds,
        masterGainValue: plan.masterGainValue,
        defaultTempo: renderContext.defaultTempo,
        changes: renderContext.changes,
        projectPpqEndpoints: renderContext.projectPpqEndpoints,
        resolveTempoAtBeat: renderContext.resolveTempoAtBeat,
        renderableTracks: plan.allRenderableTracks,
        projectTracks: renderContext.tracks?.tracks,
        scheduledTracks: plan.scheduledTracks,
        contributingTrackIds: plan.contributingTrackIds,
        soloGatedByTrackId: plan.soloGatedByTrackId,
        sendAudition: plan.sendAudition,
        vcaMultiplierByTrackId: plan.vcaMultiplierByTrackId,
        onWarning,
        onProgress,
        abortSignal,
        hostedPluginRuntime,
        printsCompensationHead: plan.printsCompensationHead,
        outputWindow: {
            startFrame: compensationHeadFrameCount + input.historyFrameCount,
            frameCount: input.outputFrameCount,
        },
    });
    if (native.outcome === 'rendered') {
        return { buffer: native.buffer, compensationHeadFrameCount: 0, cropped: true };
    }
    if (requiresSavedDetector) {
        throw createExportError(
            `Audio export failed for saved ${activeSavedDetector.format} detector route on ` +
                `"${activeSavedDetector.targetTrack.name}": ${native.reason}`
        );
    }
    onWarning?.(`The native engine declined this export (${native.reason}); rendering through Web Audio.`);
    return null;
}
