import { type ScheduleCall } from '../../repositories/offlineScheduler/makeOfflineFrameScheduler';

import { getCompensationDelay } from '../latencyCompensation/compensation/getCompensationDelay';

import { type buildOfflineWebAudioGraph } from './buildOfflineWebAudioGraph';
import { type captureOfflineRenderInput } from './captureOfflineRenderInput';
import { checkCancel } from './checkCancel';
import { collectDeviceRuntimeFailures } from './collectDeviceRuntimeFailures';
import { MIN_RENDER_TIMEOUT_MS, RENDER_TIMEOUT_MULTIPLIER } from './constants';
import { createRenderCancelSource } from './createRenderCancelSource';
import { renderInSegments } from './renderInSegments';
import { type resolveOfflineMixPlan } from './resolveOfflineMixPlan';
import { scheduleOfflineVcaAutomation } from './scheduleOfflineVcaAutomation';
import { schedulePendingSuspends } from './schedulePendingSuspends';
import { scheduleTrackClips } from './scheduleTrackClips';
import { type OfflineRenderOptions, type PendingWorkletEvent } from './types';
import { yieldToMain } from './yieldToMain';

type ScheduleInput = {
    input: ReturnType<typeof captureOfflineRenderInput>;
    plan: ReturnType<typeof resolveOfflineMixPlan>;
    graph: Awaited<ReturnType<typeof buildOfflineWebAudioGraph>>;
    offlineCtx: OfflineAudioContext;
    masterGain: GainNode;
    scheduleFrame: ScheduleCall;
    callbacks: Pick<OfflineRenderOptions, 'onProgress' | 'onWarning' | 'abortSignal'>;
};

function renderScheduledMix({ plan, graph, offlineCtx, callbacks }: ScheduleInput): Promise<AudioBuffer> {
    const {
        sourceTracks,
        renderContext: { durationSeconds },
    } = plan;
    const { deviceEntriesByTrack } = graph;
    const { onProgress } = callbacks;
    // Render in suspendable segments. Each boundary is both a
    // real abort point (a cancelled render is left suspended rather than
    // running to completion in the background) and the only truthful
    // progress signal the API offers, replacing the old eased timer that
    // animated toward 97% regardless of what the renderer was doing.
    // Scheduling owns 0-50%, so the render phase maps onto the back half.
    const schedulingFrac = sourceTracks.length > 0 ? 0.5 : 0;
    const renderTimeoutMs = Math.max(MIN_RENDER_TIMEOUT_MS, durationSeconds * RENDER_TIMEOUT_MULTIPLIER * 1000);
    let onRenderProgress: ((fraction: number) => void) | undefined;
    if (onProgress) {
        onRenderProgress = (fraction) => onProgress(schedulingFrac + fraction * (1 - schedulingFrac));
    }
    return renderInSegments({
        offlineCtx,
        durationSeconds,
        timeoutMs: renderTimeoutMs,
        ...collectDeviceRuntimeFailures(deviceEntriesByTrack),
        onRenderProgress,
        cancelSource: createRenderCancelSource(callbacks.abortSignal),
    });
}

export async function scheduleOfflineMix(args: ScheduleInput): Promise<AudioBuffer> {
    const { input, plan, graph, offlineCtx, masterGain, scheduleFrame, callbacks } = args;
    const { onWarning, onProgress, abortSignal } = callbacks;
    const { scheduledTracks, sourceTracks, renderContext } = plan;
    const {
        tracks,
        midi,
        durationSeconds,
        regionEndSeconds,
        defaultTempo,
        changes,
        projectMidiEvents,
        projectPpqEndpoints,
        beatAtSecondsFromAnchor,
        resolveTempoAtBeat,
        processYeastMidi,
        selectMidiEventProbability,
        projectChordPitch,
        evaluateAutomationValue,
        resolveArticulationId,
        projectClipControllers,
        projectChannelBend,
    } = renderContext;
    const { trackStripsById, sendAutomationParamsByTrack, deviceEntriesByTrack } = graph;
    const pendingWorkletEvents: PendingWorkletEvent[] = [];
    let scheduled = 0;
    // Schedule the tracks that can still reach the mix — audible ones plus the
    // cue-send-only ones above — while keeping the full routing graph alive so
    // buses, targets, and the master strip behave like live playback.
    for (const track of scheduledTracks) {
        checkCancel(abortSignal);

        const strip = trackStripsById.get(track.id);
        if (!strip) {
            continue;
        }

        await scheduleTrackClips({
            captured: input.scheduling,
            offlineCtx,
            track,
            midi: midi!,
            trackInputNode: strip.inputNode,
            trackGainNode: strip.faderNode,
            trackPreFaderTap: strip.preFaderTap,
            trackPanNode: strip.panNode,
            sendAutomationParams: sendAutomationParamsByTrack.get(track.id),
            destination: masterGain,
            durationSeconds,
            regionEndSeconds,
            defaultTempo,
            changes,
            projections: {
                projectMidiEvents,
                projectPpqEndpoints,
                beatAtSecondsFromAnchor,
                resolveTempoAtBeat,
                processYeastMidi,
                selectMidiEventProbability,
                projectChordPitch,
                evaluateAutomationValue,
                resolveArticulationId,
                projectClipControllers,
                projectChannelBend,
            },
            onWarning,
            pendingWorkletEvents,
            // Keep canonical project order for Toaster pad indexes. The
            // scheduler skips inaudible children only after indexing.
            allTracks: tracks?.tracks ?? [],
            deviceEntriesByTrack,
            regionStartBeat: 0,
            scheduleFrame,
            // Dedicated `vcaGainNode` sits in series after `faderNode`, so the
            // member's gain lane drives `faderNode` without folding VCA in.
            vcaMultiplier: 1,
            abortSignal,
        });

        scheduled++;
        onProgress?.((scheduled / Math.max(1, sourceTracks.length)) * 0.5); // scheduling = 0-50%
    }

    const projectTracks = tracks?.tracks ?? [];
    const lanes = input.scheduling?.automationLanes ?? [];
    const hasActiveVcaTracks = projectTracks.some((track) => track.kind === 'vca' && !track.disabled);
    if (hasActiveVcaTracks && lanes.length > 0) {
        const targetStrips = scheduledTracks.flatMap((track) => {
            const strip = trackStripsById.get(track.id);
            if (!strip) {
                return [];
            }
            return [
                {
                    track,
                    strip,
                    compensationDelaySec: input.scheduling?.latency
                        ? getCompensationDelay(track.id, undefined, undefined, input.scheduling.latency)
                        : 0,
                },
            ];
        });
        function projectBeatToSeconds(beat: number): number {
            return projectPpqEndpoints({
                startPpq: beat,
                endPpq: beat,
                defaultTempo,
                sampleRate: offlineCtx.sampleRate,
                changes,
            }).startSeconds;
        }
        scheduleOfflineVcaAutomation({
            projectTracks,
            targetStrips,
            lanes,
            durationSeconds,
            changes,
            regionStartBeat: 0,
            projectBeatToSeconds,
            sampleRate: offlineCtx.sampleRate,
        });
    }

    // Register all worklet note suspend points ONCE after all tracks are scheduled.
    // This prevents duplicate suspend() calls when multiple tracks target the same frame.
    schedulePendingSuspends(offlineCtx, pendingWorkletEvents, durationSeconds);

    checkCancel(abortSignal);

    // Yield so the UI can paint the scheduling-complete mark before startRendering() blocks.
    await yieldToMain();

    return renderScheduledMix(args);
}
