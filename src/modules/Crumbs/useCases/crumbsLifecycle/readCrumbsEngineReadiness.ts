import { isCrumbsNativeAvailable } from '../../repositories/crumbsBridge/isCrumbsNativeAvailable';

import type { CrumbsNativeLifecycle } from '../../stores/crumbsNativeLifecycleStore';

export type CrumbsEngineWitnesses = Readonly<{
    /** The engine reports it holds this device's instance (`crumbsEngineAttachmentStore`). */
    attachedNatively: boolean;
    /** This device has instance state to write to (`crumbsStore`). */
    hasInstanceState: boolean;
    /** How far this device's native instance got (`crumbsNativeLifecycleStore`). */
    nativeLifecycle: CrumbsNativeLifecycle | undefined;
}>;

/**
 * Whether a write from the panel reaches a sampler: `true` when one does,
 * `false` when there is none behind this device, and `null` while that is not
 * yet decided.
 *
 * On native builds creation and playback-state restore must finish before the
 * attachment mirror can establish readiness. A bound dormant instance parks
 * writes until the engine attaches it. A failed create without an attachment
 * has no native instance. Panel state alone only reflects the project.
 *
 * On the browser build no native instance is in question: the worklet node on
 * the strip takes the write, and the store entry the panel ensures on mount is
 * what says the node's state exists. `null` there is the first frames before
 * that entry lands.
 */
export function readCrumbsEngineReadiness(witnesses: CrumbsEngineWitnesses): boolean | null {
    if (witnesses.nativeLifecycle === 'creating') {
        return null;
    }
    if (witnesses.nativeLifecycle === 'restore-failed') {
        return false;
    }
    if (witnesses.attachedNatively) {
        return true;
    }
    if (!isCrumbsNativeAvailable()) {
        return witnesses.hasInstanceState ? true : null;
    }
    if (witnesses.nativeLifecycle === 'bound') {
        return true;
    }
    return witnesses.nativeLifecycle === 'failed' ? false : null;
}
