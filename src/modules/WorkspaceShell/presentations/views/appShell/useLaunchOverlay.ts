import { useEffect, useState } from 'react';

export type LaunchOverlayProject = {
    initialized: boolean;
    loading: boolean;
};

export type LaunchOverlay = {
    showLaunch: boolean;
    launchExiting: boolean;
};

// Outlasts LaunchScreen's 200 ms exit fade.
const LAUNCH_EXIT_UNMOUNT_MS = 250;

/**
 * Under reduced motion the launch overlay drops its exit transition, so it is
 * unmounted at once rather than left as a transparent aria-modal dialog.
 */
function launchExitUnmountDelayMs(): number {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : LAUNCH_EXIT_UNMOUNT_MS;
}

/**
 * The launch-overlay exit must be MONOTONIC. `project.initialized` is a
 * transient projectStore flag (stripped from the CRDT, reconstructed on
 * every re-hydrate the projection bridge fires as a template loads); under
 * load a template can finish loading — tracks and devices all live behind
 * the overlay — yet the overlay stays wedged because `initialized`
 * momentarily reads false again, or a store notification lands stale. The
 * old `showLaunch && initialized && !loading` derivation let that single
 * blip re-block the launch screen forever (intermittent template-launch
 * hang under load). Latch "ready" the first time the project is ready under
 * the launch screen so a later blip cannot un-exit it, and never re-reveal
 * the launch screen once a project has been readied.
 */
export const useLaunchOverlay = (project: LaunchOverlayProject, safeStartPromptOpen = false): LaunchOverlay => {
    // We start hidden (loading:true is the default). New-user loading completion
    // shows the launch screen; initialization derives the exit animation and the
    // existing timer unmounts it after the fade (at once under reduced motion).
    const [showLaunch, setShowLaunch] = useState(false);
    const [launchReady, setLaunchReady] = useState(false);
    const projectReady = project.initialized && !project.loading;
    const launchExiting = showLaunch && launchReady;

    // The `!launchReady` guard makes the launch screen strictly BOOT-ONLY: it is
    // revealed once per session and never again. That matches today's product —
    // there is no close-project / return-to-launch flow, so `initialized: false`
    // only ever appears in the store defaults (cold start) or as the transient
    // mid-load blip this latch is here to absorb. If a future "close project ->
    // launch screen" feature lands, it must reset `launchReady` (setLaunchReady(false))
    // wherever it re-reveals the launch screen, or this guard will suppress it.
    if (!project.initialized && !project.loading && !safeStartPromptOpen && !showLaunch && !launchReady) {
        setShowLaunch(true);
    }
    if (showLaunch && projectReady && !launchReady) {
        setLaunchReady(true);
    }

    useEffect(() => {
        if (!launchExiting) {
            return undefined;
        }
        const timer = setTimeout(() => {
            setShowLaunch(false);
        }, launchExitUnmountDelayMs());
        return () => clearTimeout(timer);
    }, [launchExiting]);

    return { showLaunch, launchExiting };
};
