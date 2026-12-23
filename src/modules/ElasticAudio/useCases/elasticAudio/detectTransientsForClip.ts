import { trackStore } from '#/modules/Arrangement/stores';
import { preferencesStore } from '#/modules/Preferences/stores';
import { getSettledProjectId } from '#/modules/Project/stores';
import { readTempoAtBeat, tempoMapStore, transportStore } from '#/modules/Transport/stores';

import { cancelTransientDetection } from './cancelTransientDetection';
import { elasticRootIdentityProviderState } from './elasticRootIdentityProviderState';
import { readProductTransientOnsets } from './readProductTransientOnsets';
import { transientDetectionLifecycle } from './transientDetectionLifecycle';
import { MAX_SOURCE_SECONDS, PRODUCT_MAX_CHANNEL_SAMPLES } from './transientSourceLimits';

/** Yield past visible rendering; a hidden page can finish without its suspended animation frame. */
function waitForCommitFrame(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) {
        return Promise.resolve(false);
    }
    if (document.hidden) {
        return Promise.resolve(true);
    }
    return new Promise((resolve) => {
        const channel = new MessageChannel();
        let frame: number | undefined;
        let settled = false;
        const finish = (admitted: boolean): void => {
            if (settled) {
                return;
            }
            settled = true;
            if (frame !== undefined) {
                cancelAnimationFrame(frame);
            }
            channel.port1.close();
            channel.port2.close();
            signal.removeEventListener('abort', abort);
            document.removeEventListener('visibilitychange', visibilityChanged);
            window.removeEventListener('pagehide', abort);
            resolve(admitted);
        };
        const abort = (): void => finish(false);
        const visibilityChanged = (): void => {
            if (document.hidden) {
                finish(true);
            }
        };
        signal.addEventListener('abort', abort, { once: true });
        document.addEventListener('visibilitychange', visibilityChanged);
        window.addEventListener('pagehide', abort, { once: true });
        channel.port1.onmessage = () => finish(true);
        frame = requestAnimationFrame(() => {
            frame = undefined;
            if (!settled) {
                // Promise continuations must run in a new task, outside rendering's microtask checkpoint.
                channel.port2.postMessage(undefined);
            }
        });
    });
}

type ProductRead = Awaited<ReturnType<typeof readProductTransientOnsets>>;
type DetectionReady = Extract<ProductRead, { status: 'complete' }> & {
    tempo: number;
    completeUnchanged: () => boolean;
};
type DetectionLifetime = {
    readonly signal: AbortSignal;
    isCurrent(): boolean;
    waitForFrame(): Promise<boolean>;
};

function findClipStartBeat(clipId: string): number | undefined {
    for (const track of trackStore.value?.tracks ?? []) {
        const clip = track.clips.find((entry) => entry.id === clipId && entry.type === 'audio');
        if (clip) {
            return clip.startBeat;
        }
    }
    return undefined;
}

function readClipDetectionTempo(clipId: string): { baseTempo: number; clipTempo: number } | undefined {
    const baseTempo = transportStore.value?.tempo;
    if (!baseTempo || !Number.isFinite(baseTempo) || baseTempo <= 0) {
        return undefined;
    }
    const startBeat = findClipStartBeat(clipId);
    let clipTempo = baseTempo;
    if (startBeat !== undefined) {
        clipTempo = readTempoAtBeat({
            beat: startBeat,
            clock: { tempo: baseTempo, changes: tempoMapStore.value?.changes ?? [] },
        });
    }
    if (!Number.isFinite(clipTempo) || clipTempo <= 0) {
        return undefined;
    }
    return { baseTempo, clipTempo };
}

function isTempoCurrent(clipId: string, initialTempo: { baseTempo: number; clipTempo: number } | undefined): boolean {
    if (!initialTempo) {
        return false;
    }
    return (
        transportStore.value?.tempo === initialTempo.baseTempo &&
        readClipDetectionTempo(clipId)?.clipTempo === initialTempo.clipTempo
    );
}

function createDetectionAuthority(
    clipId: string,
    controller: AbortController,
    captureRootIdentity: NonNullable<typeof elasticRootIdentityProviderState.captureRootIdentity>,
    signal: AbortSignal | undefined
) {
    const abort = (): void => controller.abort();
    const deadline = performance.now() + 30_000;
    let timedOut = false;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const expired = (): boolean => timedOut || performance.now() >= deadline;
    window.addEventListener('pagehide', abort, { once: true });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) {
        abort();
    }
    const projectId = getSettledProjectId();
    const root = captureRootIdentity();
    const initialTempo = readClipDetectionTempo(clipId);
    const preference = preferencesStore.value?.elasticTransientSensitivity;
    const unsubscribePreference = preferencesStore.subscribe((state) => {
        if (state?.elasticTransientSensitivity !== preference) {
            abort();
        }
    });
    const unsubscribeTempoMap = tempoMapStore.subscribe(() => {
        if (!initialTempo || readClipDetectionTempo(clipId)?.clipTempo !== initialTempo.clipTempo) {
            abort();
        }
    });
    let unsubscribeSource: (() => void) | undefined;
    const observeSourceOwnership = (sourceIsCurrent: () => boolean): void => {
        // A restored source must not revive work that lost ownership between awaits.
        unsubscribeSource = trackStore.subscribe(() => {
            if (!sourceIsCurrent()) {
                abort();
            }
        });
    };
    const isCurrent = (): boolean =>
        !controller.signal.aborted &&
        !expired() &&
        transientDetectionLifecycle.owns(clipId, controller) &&
        preferencesStore.value?.elasticTransientSensitivity === preference &&
        elasticRootIdentityProviderState.captureRootIdentity === captureRootIdentity &&
        captureRootIdentity() === root &&
        getSettledProjectId() === projectId &&
        isTempoCurrent(clipId, initialTempo);
    const dispose = (): void => {
        if (deadlineTimer !== undefined) {
            clearTimeout(deadlineTimer);
        }
        window.removeEventListener('pagehide', abort);
        signal?.removeEventListener('abort', abort);
        unsubscribePreference();
        unsubscribeTempoMap();
        unsubscribeSource?.();
    };
    if (!projectId || !initialTempo) {
        dispose();
        return undefined;
    }
    deadlineTimer = setTimeout(
        () => {
            timedOut = true;
            abort();
        },
        Math.max(0, deadline - performance.now())
    );
    return {
        projectId,
        tempo: initialTempo.clipTempo,
        expired,
        isCurrent,
        dispose,
        abort,
        observeSourceOwnership,
    };
}

export function detectTransientsForClip(
    clipId: string,
    sensitivity: number,
    signal?: AbortSignal
): Promise<Extract<ProductRead, { status: 'failed' }> | DetectionReady>;
export function detectTransientsForClip<Result>(
    clipId: string,
    sensitivity: number,
    signal: AbortSignal | undefined,
    consume: (ready: DetectionReady, lifetime: DetectionLifetime) => Promise<Result>
): Promise<Extract<ProductRead, { status: 'failed' }> | { status: 'consumed'; value: Result }>;
/** Keep source and abort ownership alive throughout an async product consumer; Arrangement owns its final write. */
export async function detectTransientsForClip<Result>(
    clipId: string,
    sensitivity: number,
    signal?: AbortSignal,
    consume?: (ready: DetectionReady, lifetime: DetectionLifetime) => Promise<Result>
) {
    cancelTransientDetection(clipId);
    const captureRootIdentity = elasticRootIdentityProviderState.captureRootIdentity;
    if (!captureRootIdentity) {
        return { status: 'failed' as const, code: 'stale-source' as const };
    }
    const controller = new AbortController();
    transientDetectionLifecycle.activate(clipId, controller);
    const authority = createDetectionAuthority(clipId, controller, captureRootIdentity, signal);
    if (!authority) {
        return { status: 'failed' as const, code: 'stale-source' as const };
    }
    const { projectId, tempo, expired, isCurrent, dispose, abort } = authority;
    try {
        const result = await readProductTransientOnsets({
            clipId,
            sensitivity,
            projectId,
            isProjectRevisionCurrent: isCurrent,
            maxSourceSeconds: MAX_SOURCE_SECONDS,
            maxChannelSamples: PRODUCT_MAX_CHANNEL_SAMPLES,
            timeoutMs: 30_000,
            signal: controller.signal,
            onAnalysisStarted: () => undefined,
            observeSourceOwnership: authority.observeSourceOwnership,
        });
        if (expired()) {
            return { status: 'failed' as const, code: 'analysis-timed-out' as const };
        }
        if (result.status === 'failed') {
            return result;
        }
        const ready: DetectionReady = {
            ...result,
            tempo,
            isCurrent: () => isCurrent() && result.isCurrent(),
            completeUnchanged: () =>
                isCurrent() && result.isCurrent() && transientDetectionLifecycle.completeUnchanged(clipId, controller),
        };
        if (consume) {
            const value = await consume(ready, {
                signal: controller.signal,
                isCurrent: ready.isCurrent,
                waitForFrame: async () =>
                    ready.isCurrent() && (await waitForCommitFrame(controller.signal)) && ready.isCurrent(),
            });
            if (expired()) {
                return { status: 'failed' as const, code: 'analysis-timed-out' as const };
            }
            return { status: 'consumed' as const, value };
        }
        if (!(await waitForCommitFrame(controller.signal))) {
            abort();
            return { status: 'failed' as const, code: 'cancelled' as const };
        }
        if (expired()) {
            return { status: 'failed' as const, code: 'analysis-timed-out' as const };
        }
        return ready;
    } finally {
        dispose();
        // Retain the identity through final commit validation. The next request or
        // explicit cancellation revokes it even after the Worker has settled.
    }
}
