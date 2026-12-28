import { logger } from '#/infra/logger/appLogger';
import { projectTrackToLiveStrip, reconcileExternalPluginStatesFromProject } from '#/modules/Arrangement/useCases';
import { retireCrumbsWorkletsForRootReplacement } from '#/modules/AudioEngine/useCases';
import {
    captureProjectRootIdentity,
    DOC_PREFIX_ROOT,
    subscribeToActiveRootInstallations,
    subscribeToCrdtChanges,
} from '#/modules/CrdtDocument/useCases';
import { configureCrumbsSampleProjectAccess, reconcileCrumbsDeviceStatesFromProject } from '#/modules/Crumbs/useCases';
import { reconcileGrinderNeuralModelsFromProject } from '#/modules/Grinder/useCases';
import { reconcileLevainDeviceStatesFromProject } from '#/modules/Levain/useCases';
import { reconcileToasterKitsFromProject } from '#/modules/Toaster/useCases';
import { runAllEffects } from '#/utils/runEffects';

import { createCrumbsSampleProjectAccess } from './createCrumbsSampleProjectAccess';
import { initCrumbsSamplePush } from './initCrumbsSamplePush';

type RetiredCrumbsPending = {
    root: string;
    retirement: ReturnType<typeof retireCrumbsWorkletsForRootReplacement>;
    pending: Set<string>;
};

function processRetiredCrumbs(current: RetiredCrumbsPending, isCurrent: () => boolean, clear: () => void): void {
    const effects = [...current.pending].map((trackId) => () => {
        if (!isCurrent()) {
            return;
        }
        current.pending.delete(trackId);
        const result = projectTrackToLiveStrip({ mode: 'retired-crumbs', trackId, token: current.retirement.token });
        if (isCurrent() && result.status === 'retry') {
            current.pending.add(trackId);
        }
    });
    try {
        runAllEffects(effects);
    } finally {
        if (isCurrent() && current.pending.size === 0) {
            clear();
        }
    }
}

/**
 * Re-run the Toaster, Levain and Crumbs device sweeps on every change to the
 * project document (#4764).
 *
 * A remote peer's device-state commit lands through the CRDT without ever
 * re-running an app action, and undo and bulk operations rewrite the document
 * the same way, so the modules' local triggers (their persistence
 * subscribers, device registration) never fire for them: a session that had
 * already loaded a device kept playing, showing and rendering its stale
 * deviceState until reload — and its next local edit committed the stale
 * store over the peer's change. This subscription re-runs each owner's sweep
 * on every project-document change, mirroring
 * `initGrandBouleDocumentReconciliation` (#4894). It lives in the app seam,
 * beside the Grand Boule twin, because the per-device reconciles reach their
 * engine doors (and the Toaster and Levain barrels are one CrdtDocument-edge
 * away from closing `no-circular` cycles through AudioEngine) — the sweep
 * functions the modules export carry no document-domain imports at all.
 *
 * A change to a document that backs no project store is ignored: a specific
 * other doc id is a branch snapshot or `__branches__`, while `undefined`
 * marks a bulk operation (load / merge / snapshot) that always reconciles —
 * the same filter the projection bridge applies.
 *
 * The sweep is deferred one microtask so it reads the track store after the
 * projection bridge has re-projected this same change into it — this
 * registers at bootstrap, the bridge at session start, and listeners run in
 * registration order — and the guard collapses a burst of notifications into
 * one pass instead of one sweep per document write.
 */
export function initDeviceStateReconciliation(): () => void {
    let subscribed = true;
    let sweepScheduled = false;
    let shouldReconcileExternalPlugins = false;
    const sampleAccess = createCrumbsSampleProjectAccess();
    const disposeSampleAccess = configureCrumbsSampleProjectAccess(sampleAccess.capture);
    const disposeSamplePush = initCrumbsSamplePush();
    let root = captureProjectRootIdentity();
    let retired: RetiredCrumbsPending | undefined;
    let changedRoot: string | undefined;
    const unsubscribe = subscribeToCrdtChanges((docId, hint) => {
        if (docId !== undefined && docId !== DOC_PREFIX_ROOT) {
            return;
        }
        if (hint === undefined) {
            shouldReconcileExternalPlugins = true;
        }
        // Observe removal/replacement before burst coalescing can hide an owner ABA.
        sampleAccess.refresh();
        changedRoot = captureProjectRootIdentity();
        if (sweepScheduled) {
            return;
        }
        sweepScheduled = true;
        queueMicrotask(() => {
            sweepScheduled = false;
            const reconcileExternalPlugins = shouldReconcileExternalPlugins;
            shouldReconcileExternalPlugins = false;
            if (!subscribed) {
                return;
            }
            reconcileToasterKitsFromProject();
            reconcileLevainDeviceStatesFromProject();
            reconcileCrumbsDeviceStatesFromProject();
            reconcileGrinderNeuralModelsFromProject();
            if (reconcileExternalPlugins) {
                reconcileExternalPluginStatesFromProject();
            }
            const current = retired;
            if (current && current.root === changedRoot && current.root === captureProjectRootIdentity()) {
                processRetiredCrumbs(
                    current,
                    () => subscribed && retired === current && captureProjectRootIdentity() === current.root,
                    () => {
                        retired = undefined;
                    }
                );
            }
        });
    });
    const unsubscribeRoot = subscribeToActiveRootInstallations(() => {
        const installed = captureProjectRootIdentity();
        if (installed === root) {
            return;
        }
        root = installed;
        const retirement = retireCrumbsWorkletsForRootReplacement();
        if (root !== installed || captureProjectRootIdentity() !== installed) {
            return;
        }
        retired = { root: installed, retirement, pending: new Set(retirement.trackIds) };
        for (const diagnostic of retirement.diagnostics) {
            logger.warn(diagnostic);
        }
    });
    return () => {
        subscribed = false;
        retired = undefined;
        unsubscribe();
        unsubscribeRoot();
        disposeSamplePush();
        disposeSampleAccess();
        sampleAccess.dispose();
    };
}
