import { logger } from '#/infra/logger/appLogger';

import { advanceRuntimeDiscontinuityEpoch, retirePreviewBindings } from './yeastRuntimeContinuity';
import { retireOrdinaryStartup, retirePreparedWorker } from './yeastRuntimeNodeLifecycle';
import { collectActiveOutputNotes } from './yeastRuntimeOutputNotes';
import { clearAppliedProjection } from './yeastRuntimeProjection';
import { YEAST_RUNTIME_SESSION_VERSION, yeastRuntimeSession as session } from './yeastRuntimeSession';

function retainedRuntimeNeedsRebind(): boolean {
    return (
        session.version === YEAST_RUNTIME_SESSION_VERSION &&
        (session.node !== null || session.nodePromise !== null || session.preparedWorker !== null)
    );
}

function collectRetainedOutputState(isCurrentVersion: boolean): {
    pendingNotesOff: ReturnType<typeof collectActiveOutputNotes>;
    pendingOutputPanic: boolean;
} {
    const priorNotesOff = isCurrentVersion && Array.isArray(session.pendingNotesOff) ? session.pendingNotesOff : [];
    const priorPanic = isCurrentVersion && session.pendingOutputPanic === true;
    const activeNotesOff = collectActiveOutputNotes(session, session.generation);
    const pendingNotesOff = [...priorNotesOff, ...activeNotesOff];
    const hadActiveOutputNotes = activeNotesOff.length > 0;
    const retainedRuntimeMayOwnOutput =
        session.context !== null || session.nodePromise !== null || session.node !== null;
    return {
        pendingNotesOff,
        pendingOutputPanic: priorPanic || retainedRuntimeMayOwnOutput || hadActiveOutputNotes,
    };
}

/**
 * Retained pre-v9 sessions either use the pitch-only host note-off contract,
 * predate the preview sidecar listener, or deliver preview inline with scheduler
 * replies. A same-version HMR evaluation also owns fresh listener closures, so
 * revoke any retained Worker generation instead of leaving it bound to the old
 * module's preview tap.
 */
function migrateRetainedYeastRuntimeSession(): void {
    const isCurrentVersion = session.version === YEAST_RUNTIME_SESSION_VERSION;
    if (isCurrentVersion && !retainedRuntimeNeedsRebind()) {
        return;
    }

    retirePreparedWorker();
    retireOrdinaryStartup();
    const staleNode = session.node;
    const retainedOutputState = collectRetainedOutputState(isCurrentVersion);
    advanceRuntimeDiscontinuityEpoch();
    retirePreviewBindings(staleNode);
    session.version = YEAST_RUNTIME_SESSION_VERSION;
    if (Number.isSafeInteger(session.generation) && session.generation < Number.MAX_SAFE_INTEGER) {
        session.generation += 1;
    } else {
        session.generation = 1;
    }
    session.context = null;
    session.node = null;
    session.nodePromise = null;
    session.preparedWorker = null;
    session.startupController = null;
    session.processTail = Promise.resolve();
    session.projectionRevision = 0;
    clearAppliedProjection(session);
    session.status = 'uninitialized';
    session.error = undefined;
    session.onNotesOff = null;
    session.pendingNotesOff = retainedOutputState.pendingNotesOff;
    session.onOutputPanic = null;
    session.pendingOutputPanic = retainedOutputState.pendingOutputPanic;
    session.pendingAllNotesOff = null;
    session.activeOutputNotes = new Map();
    session.activeOutputVoiceCount = 0;
    if (staleNode) {
        try {
            staleNode.destroy();
        } catch (error: unknown) {
            logger.warn('[Yeast] Stale HMR runtime destroy failed:', error);
        }
    }
}

export { migrateRetainedYeastRuntimeSession };
