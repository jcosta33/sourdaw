import { logger } from '#/infra/logger/appLogger';
import {
    describeAppActionRefusal,
    executeAppAction,
    isAppActionAdmissionRefusal,
    isAppActionConflictError,
} from '#/modules/Command/useCases';
import { preferencesStore } from '#/modules/Preferences/stores';
import { defaultPreferences, updatePreferences } from '#/modules/Preferences/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { elasticAudioStore } from '../../stores/elasticAudio';

import { captureElasticDetectionOwner } from './captureElasticDetectionOwner';
import { elasticSensitivityDependencies } from './elasticSensitivityDependencies';
import { readReportedTransientDetectionReason } from './readReportedTransientDetectionReason';
import { transientDetectionLifecycle } from './transientDetectionLifecycle';
import { ABANDONED_DETECTION_REASON } from './transientDetectionReasons';
import { transientDetectionRevision } from './transientDetectionRevision';

const DEBOUNCE_MS = 150;
type PendingState = {
    timer: ReturnType<typeof setTimeout>;
    completion: ReturnType<typeof Promise.withResolvers<void>>;
    dispose: () => void;
    abort: () => void;
};
let pending: PendingState | undefined;
let inFlight: PendingState | undefined;
let generation = 0;

function hasDetectionAcknowledgment(committed: boolean, clipId: string, revision: number): boolean {
    if (committed) {
        return true;
    }
    // The registered Detect takes its own revision once; another invocation cannot acknowledge this one.
    const unchanged = transientDetectionLifecycle.readCompletion(clipId, revision + 1);
    return unchanged?.status === 'unchanged';
}

function completeOwnedSensitivityDetection(clipId: string, revision: number, committed: boolean): void {
    // A successor retires an unchanged receipt as well as an already committed one.
    if (transientDetectionRevision(clipId) > revision + 1) {
        return;
    }
    if (!hasDetectionAcknowledgment(committed, clipId, revision)) {
        throw new Error('Transient detection completed without a committed mutation');
    }
}

function captureSensitivityOwner(sensitivity: number, signal?: AbortSignal) {
    try {
        if (!elasticSensitivityDependencies.captureRootIdentity) {
            throw new Error('Elastic sensitivity root identity capture is not configured');
        }
        return captureElasticDetectionOwner(elasticSensitivityDependencies, signal);
    } catch (error) {
        updatePreferences({ patch: { elasticTransientSensitivity: sensitivity } });
        logger.error(error instanceof Error ? error : new Error('Transient detection failed', { cause: error }));
        notifyUser('Transient detection failed. Try again.', 'error');
        return undefined;
    }
}

/** A newer Detect, a closed pane or a tempo change took the run over; nobody is told about it. */
function isAbandonedRun(error: unknown): boolean {
    return isAppActionConflictError(error) && error.reason === ABANDONED_DETECTION_REASON;
}

function reportSensitivityFailure(error: unknown, signal: AbortSignal): void {
    if (isAppActionAdmissionRefusal(error)) {
        notifyUser(describeAppActionRefusal('detectTransients'), 'warning');
        return;
    }
    if (signal.aborted || isAbandonedRun(error)) {
        return;
    }
    logger.error(error instanceof Error ? error : new Error('Transient detection failed', { cause: error }));
    if (readReportedTransientDetectionReason(error) === null) {
        notifyUser('Transient detection failed. Try again.', 'error');
    }
}

type SensitivityOwner = NonNullable<ReturnType<typeof captureSensitivityOwner>>;

function clearRedetectingClipIfCurrent(request: number): void {
    if (request === generation) {
        elasticAudioStore.update((state) => (state ? { ...state, redetectingClipId: null } : state));
    }
}

function isSensitivityOwnerActive(owner: SensitivityOwner): owner is SensitivityOwner & { clipId: string } {
    return (
        owner.validSource && owner.clipId !== null && !owner.isInvalidated() && !owner.signal.aborted && owner.matches()
    );
}

function canCommitSensitivityDetection(owner: SensitivityOwner, request: number): boolean {
    return !owner.isInvalidated() && !owner.signal.aborted && request === generation && owner.matches();
}

function bindSensitivityAbortCleanup(owner: SensitivityOwner, request: number): () => void {
    const onAbort = (): void => {
        clearRedetectingClipIfCurrent(request);
    };
    owner.signal.addEventListener('abort', onAbort, { once: true });
    return () => {
        owner.signal.removeEventListener('abort', onAbort);
        owner.dispose();
    };
}

async function runSensitivityDetection(
    owner: SensitivityOwner,
    request: number,
    scheduled: PendingState,
    cleanup: () => void
): Promise<void> {
    try {
        if (!isSensitivityOwnerActive(owner) || request !== generation) {
            return;
        }
        if (transientDetectionRevision(owner.clipId) !== owner.revision) {
            return;
        }
        const currentSensitivity =
            preferencesStore.value?.elasticTransientSensitivity ?? defaultPreferences.elasticTransientSensitivity;
        let committed = false;
        await executeAppAction(
            { type: 'detectTransients', payload: { clipId: owner.clipId, sensitivity: currentSensitivity } },
            {
                signal: owner.signal,
                onCommitted: () => {
                    committed = true;
                },
            }
        );
        if (!canCommitSensitivityDetection(owner, request)) {
            return;
        }
        completeOwnedSensitivityDetection(owner.clipId, owner.revision, committed);
    } catch (error) {
        reportSensitivityFailure(error, owner.signal);
    } finally {
        if (inFlight === scheduled) {
            inFlight = undefined;
        }
        clearRedetectingClipIfCurrent(request);
        cleanup();
        scheduled.completion.resolve();
    }
}

export function setElasticSensitivity(sensitivity: number, signal?: AbortSignal): Promise<void> {
    const request = ++generation;
    const previous = pending;
    if (previous) {
        clearTimeout(previous.timer);
        previous.abort();
        previous.dispose();
        pending = undefined;
    }
    inFlight?.abort();
    inFlight?.dispose();
    const completion = previous?.completion ?? Promise.withResolvers<void>();
    const owner = captureSensitivityOwner(sensitivity, signal);
    if (!owner) {
        elasticAudioStore.update((state) => (state ? { ...state, redetectingClipId: null } : state));
        completion.resolve();
        return completion.promise;
    }
    updatePreferences({ patch: { elasticTransientSensitivity: sensitivity } });
    const stillOwned = isSensitivityOwnerActive(owner);
    elasticAudioStore.update((state) =>
        state ? { ...state, redetectingClipId: stillOwned ? owner.clipId : null } : state
    );
    if (!stillOwned) {
        owner.dispose();
        completion.resolve();
        return completion.promise;
    }
    const cleanup = bindSensitivityAbortCleanup(owner, request);
    const scheduled: PendingState = {
        completion,
        dispose: cleanup,
        abort: owner.abort,
        timer: setTimeout(() => {
            if (pending === scheduled) {
                pending = undefined;
            }
            inFlight = scheduled;
            void runSensitivityDetection(owner, request, scheduled, cleanup);
        }, DEBOUNCE_MS),
    };
    pending = scheduled;
    return completion.promise;
}
