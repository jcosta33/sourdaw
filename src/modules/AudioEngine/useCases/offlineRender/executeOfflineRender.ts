import { createRenderBusyError } from '../../errors/RenderBusyError';
import { makeOfflineFrameScheduler } from '../../repositories/offlineScheduler/makeOfflineFrameScheduler';
import { getOutputRouteDelaySeconds } from '../latencyCompensation/compensation/getOutputRouteDelaySeconds';
import { getSendRouteDelaySeconds } from '../latencyCompensation/compensation/getSendRouteDelaySeconds';

import { acquireRenderLock } from './acquireRenderLock';
import { acquireRenderLockFromAgentRender } from './acquireRenderLockFromAgentRender';
import { agentRenderNoun } from './agentRenderNoun';
import { beginExportCancellationScope } from './beginExportCancellationScope';
import { buildOfflineWebAudioGraph } from './buildOfflineWebAudioGraph';
import { canPreemptAgentRender } from './canPreemptAgentRender';
import { type captureOfflineRenderInput } from './captureOfflineRenderInput';
import { createOfflineRenderBackend } from './createOfflineRenderBackend';
import { type WebAudioOfflineBackend } from './createWebAudioOfflineBackend';
import { cropHistoryFromRenderedBuffer } from './cropHistoryFromRenderedBuffer';
import { endExportCancellationScope } from './endExportCancellationScope';
import { resolveCapturedRenderLatency } from './resolveCapturedRenderLatency';
import { resolveOfflineMixPlan } from './resolveOfflineMixPlan';
import { scheduleOfflineMix } from './scheduleOfflineMix';
import { type NativeOfflineRender, tryNativeOfflineRender } from './tryNativeOfflineRender';
import { type OfflineRenderOptions } from './types';

function withPreemption(preemption: AbortSignal, callerSignal: AbortSignal | undefined): AbortSignal {
    if (callerSignal === undefined) {
        return preemption;
    }
    return AbortSignal.any([preemption, callerSignal]);
}

function combineSignals(...signals: readonly (AbortSignal | undefined)[]): AbortSignal | undefined {
    const present = signals.filter((signal) => signal !== undefined);
    if (present.length === 0) {
        return undefined;
    }
    return AbortSignal.any(present);
}

/** A declined native render leaves no buffer, and the Web Audio render that replaces it prints the plan's head and dynamics warmup. */
function readNativeRender(
    native: NativeOfflineRender | null,
    plan: ReturnType<typeof resolveOfflineMixPlan>
): {
    buffer: AudioBuffer | undefined;
    compensationHeadFrameCount: number;
    dynamicsWarmupFrameCount: number;
    alreadyCropped: boolean;
} {
    if (native === null) {
        return {
            buffer: undefined,
            compensationHeadFrameCount: plan.compensationHeadFrameCount,
            dynamicsWarmupFrameCount: plan.dynamicsWarmupFrameCount,
            alreadyCropped: false,
        };
    }
    return { ...native, dynamicsWarmupFrameCount: 0, alreadyCropped: native.cropped === true };
}

function renderedCropStartFrame(params: {
    alreadyCropped: boolean;
    historyFrameCount: number;
    compensationHeadFrameCount: number;
    dynamicsWarmupFrameCount: number;
}): number {
    return (
        (params.alreadyCropped ? 0 : params.historyFrameCount) +
        params.compensationHeadFrameCount +
        params.dynamicsWarmupFrameCount
    );
}

function createConfiguredOfflineBackend(params: {
    offlineCtx: OfflineAudioContext;
    masterGain: GainNode;
    input: ReturnType<typeof captureOfflineRenderInput>;
    onWarning: OfflineRenderOptions['onWarning'];
    cancellationSignal: AbortSignal | undefined;
    refuseFailedFaustDevices: boolean;
}): WebAudioOfflineBackend {
    const { offlineCtx, masterGain, input, onWarning, cancellationSignal, refuseFailedFaustDevices } = params;
    const { sampleRate } = input;
    return createOfflineRenderBackend({
        context: offlineCtx,
        masterNode: masterGain,
        onWarning,
        instruments: input.instruments,
        loadedExternalInstanceIds: input.loadedExternalInstanceIds,
        cancellationSignal,
        refuseFailedFaustDevices,
        deviceLatencyMs: input.scheduling.latency.deviceLatencyMs,
        getOutputRouteDelaySeconds: (trackId) =>
            getOutputRouteDelaySeconds(trackId, sampleRate, { input: input.scheduling.latency }),
        getSendRouteDelaySeconds: (sourceTrackId, busId) =>
            getSendRouteDelaySeconds(sourceTrackId, busId, sampleRate, { input: input.scheduling.latency }),
    });
}

type WebAudioBackendSlot = { current: WebAudioOfflineBackend | undefined };

async function renderWithWebAudioBackend(params: {
    input: ReturnType<typeof captureOfflineRenderInput>;
    plan: ReturnType<typeof resolveOfflineMixPlan>;
    callbacks: Pick<OfflineRenderOptions, 'onProgress' | 'onWarning' | 'abortSignal' | 'bandLimitUnityAudioClips'>;
    abortSignal: AbortSignal | undefined;
    cancellationSignal: AbortSignal | undefined;
    refuseFailedFaustDevices: boolean;
    backend: WebAudioBackendSlot;
}): Promise<AudioBuffer> {
    const { input, plan, callbacks, abortSignal, cancellationSignal, refuseFailedFaustDevices, backend } = params;
    const { sampleRate } = input;
    const offlineCtx = new OfflineAudioContext(2, plan.frameCount, sampleRate);
    // Device construction and every track share this context’s frame scheduler.
    const scheduleFrame = makeOfflineFrameScheduler(offlineCtx);
    const masterGain = offlineCtx.createGain();
    masterGain.gain.value = plan.masterGainValue;
    masterGain.connect(offlineCtx.destination);
    const webAudioBackend = createConfiguredOfflineBackend({
        offlineCtx,
        masterGain,
        input,
        onWarning: callbacks.onWarning,
        cancellationSignal,
        refuseFailedFaustDevices,
    });
    backend.current = webAudioBackend;
    const graph = await buildOfflineWebAudioGraph({
        input,
        plan,
        offlineCtx,
        backend: webAudioBackend,
        masterNode: masterGain,
        onWarning: callbacks.onWarning,
        abortSignal,
    });
    return scheduleOfflineMix({
        input,
        plan,
        graph,
        offlineCtx,
        masterGain,
        scheduleFrame,
        callbacks,
        cancellationSignal,
    });
}

/**
 * Admission, capture and teardown share one uninterrupted lock ownership boundary, except that a
 * musician's export which finds an agent render, a measurement or a section render, holding the lock
 * first stops it and waits for its release (#4768, #5036); its capture then reads the project once
 * the lock is its own. Agent renders never preempt one another.
 */
export async function executeOfflineRender(
    capture: () => ReturnType<typeof captureOfflineRenderInput>,
    options: Pick<
        OfflineRenderOptions,
        'onProgress' | 'onWarning' | 'abortSignal' | 'lockHolder' | 'onRendered' | 'bandLimitUnityAudioClips'
    > = {}
): Promise<AudioBuffer> {
    const holder = options.lockHolder ?? 'musician-export';
    // An agent render stops on this signal beside its caller's own stop, so a musician's export
    // can end it without raising the process-wide cancel flag every other render reads.
    const preemption = new AbortController();
    let releaseLock: () => void;
    if (holder !== 'musician-export') {
        releaseLock = acquireRenderLock(holder, () => preemption.abort());
    } else if (canPreemptAgentRender()) {
        releaseLock = await acquireRenderLockFromAgentRender();
    } else {
        releaseLock = acquireRenderLock(holder);
    }
    const { abortSignal: callerSignal } = options;
    // The backend's device map is the scheduler's read model and the sole disposal root.
    // Assign it before any Web Audio preparation can yield or fail.
    const backend: WebAudioBackendSlot = { current: undefined };
    try {
        const abortSignal =
            holder === 'musician-export' ? callerSignal : withPreemption(preemption.signal, callerSignal);
        const callbacks = { ...options, abortSignal };
        // Only a musician's export owns the export cancellation scope (#4440), threaded into the
        // backend so instrument setup aborts at the moment Cancel fires rather than at the next
        // between-track checkpoint. An agent render opens none: a musician's Cancel never reaches it.
        const scopeSignal = holder === 'musician-export' ? beginExportCancellationScope() : undefined;
        // Instrument setup stops at an export cancel or at this render's own stop, whichever comes first.
        const cancellationSignal = combineSignals(scopeSignal, abortSignal);
        const input = await resolveCapturedRenderLatency(capture());
        const { historyFrameCount, outputFrameCount } = input;
        // A musician's export is the file they hear, so it prints the compensation every strip is held
        // by from the head and keeps its length (#7312). An agent render keeps the base span it measures.
        const plan = resolveOfflineMixPlan(input, callbacks.onWarning, {
            printsCompensationHead: holder === 'musician-export',
        });
        // An export's Cancel reaches a native render mid-flight through the signal instrument setup reads.
        const native = await tryNativeOfflineRender(input, plan, { ...callbacks, abortSignal: cancellationSignal });
        let { buffer, compensationHeadFrameCount, dynamicsWarmupFrameCount, alreadyCropped } = readNativeRender(
            native,
            plan
        );
        if (!buffer) {
            buffer = await renderWithWebAudioBackend({
                input,
                plan,
                callbacks,
                abortSignal,
                cancellationSignal,
                refuseFailedFaustDevices: holder === 'musician-export',
                backend,
            });
        }
        callbacks.onProgress?.(1);
        // The printed head and dynamics warmup sit between the history and the window, so all three leave together.
        // A native render that filled only its output window already dropped
        // the timeline history and printed head in bounded sections; a Web
        // Audio render (and any native result that returns its whole span)
        // still carries them at the front here.
        const cropStart = renderedCropStartFrame({
            alreadyCropped,
            historyFrameCount,
            compensationHeadFrameCount,
            dynamicsWarmupFrameCount,
        });
        const window = { buffer, historyFrameCount: cropStart, outputFrameCount };
        if (options.onRendered) {
            await options.onRendered(cropHistoryFromRenderedBuffer({ ...window, borrowed: true }));
            return buffer;
        }
        return cropHistoryFromRenderedBuffer(window);
    } catch (error) {
        // A render a musician's export stopped reports why, unless its caller stopped it first.
        if (holder !== 'musician-export' && preemption.signal.aborted && callerSignal?.aborted !== true) {
            throw createRenderBusyError(
                `The assistant's ${agentRenderNoun(holder)} stopped because an export started.`,
                error
            );
        }
        throw error;
    } finally {
        // The mixdown owns its scope's lifetime: a cancelled render's flag must
        // not outlive it (#4782). An agent render never opened one.
        if (holder === 'musician-export') {
            endExportCancellationScope();
        }
        backend.current?.dispose();
        releaseLock();
    }
}
