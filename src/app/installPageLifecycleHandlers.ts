import { cleanupUnusedFreezeFiles } from '#/modules/Arrangement/useCases';
import { crdtAutoSavePendingStore } from '#/modules/CrdtDocument/stores';
import { destroyWebMidi, initWebMidi } from '#/modules/MIDI/useCases';
import { loopStationStore, readLoopStationRecordingEngaged } from '#/modules/SessionLauncher/stores';
import { readRecordingEngaged, recordingStartStore, transportStore } from '#/modules/Transport/stores';
import { startWindowVisibilityObservation } from '#/modules/WorkspaceShell/useCases';
import { teardownYeastRuntime } from '#/modules/Yeast/useCases';
import { isDesktopRuntime } from '#/utils/desktopRuntime';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { installExternalFileDropGuard } from './installExternalFileDropGuard';
import { registerGlobalErrorHandlers } from './registerGlobalErrorHandlers';

import type { Logger } from '#/infra/logger/types';

export type InstallPageLifecycleHandlersInput = {
    readonly disposeWebMidiRealtimeProcessor: () => void;
    readonly reattachWebMidiRealtimeProcessor: () => () => void;
    readonly logger: Logger;
};

const isRecordingActive = (): boolean => readRecordingEngaged() || readLoopStationRecordingEngaged();

const hasPendingBackgroundSave = (): boolean => crdtAutoSavePendingStore.value === true;

const shouldGuardWebUnload = (hmrReloading: boolean): boolean =>
    !isDesktopRuntime() && !hmrReloading && (isRecordingActive() || hasPendingBackgroundSave());

function createWebUnloadGuard(): { sync: () => void; dispose: () => void } {
    let disposed = false;
    let attached = false;
    let hmrReloading = false;

    function handleBeforeUnload(event: BeforeUnloadEvent): void {
        if (!shouldGuardWebUnload(hmrReloading)) {
            return;
        }
        event.preventDefault();
        event.returnValue = '';
        if (isRecordingActive()) {
            notifyUser('A recording is in progress — stop recording before leaving so your take is saved.', 'warning');
        } else {
            notifyUser('Your latest changes are still being saved — wait a moment before leaving.', 'warning');
        }
    }

    function sync(): void {
        if (disposed) {
            return;
        }
        const guardRequired = shouldGuardWebUnload(hmrReloading);
        if (guardRequired && !attached) {
            window.addEventListener('beforeunload', handleBeforeUnload);
            attached = true;
            return;
        }
        if (!guardRequired && attached) {
            window.removeEventListener('beforeunload', handleBeforeUnload);
            attached = false;
        }
    }

    function handleBeforeFullReload(): void {
        if (disposed) {
            return;
        }
        hmrReloading = true;
        sync();
    }

    const unsubscribers = [
        transportStore.subscribe(sync),
        recordingStartStore.subscribe(sync),
        loopStationStore.subscribe(sync),
        crdtAutoSavePendingStore.subscribe(sync),
    ];
    sync();
    import.meta.hot?.on('vite:beforeFullReload', handleBeforeFullReload);

    function dispose(): void {
        if (disposed) {
            return;
        }
        disposed = true;
        for (const unsubscribe of unsubscribers) {
            unsubscribe();
        }
        if (attached) {
            window.removeEventListener('beforeunload', handleBeforeUnload);
            attached = false;
        }
        import.meta.hot?.off?.('vite:beforeFullReload', handleBeforeFullReload);
    }

    return { sync, dispose };
}

function createPageTransitionLifecycle(
    input: InstallPageLifecycleHandlersInput & { readonly syncUnloadGuard: () => void }
): () => void {
    let disposed = false;
    let pageHidden = false;
    let disposeRealtimeProcessor = input.disposeWebMidiRealtimeProcessor;

    function disposeYeastRealtimeBridge(): void {
        disposeRealtimeProcessor();
        teardownYeastRuntime();
    }

    function handlePageHide(event: Event): void {
        if (disposed || pageHidden) {
            return;
        }
        pageHidden = true;
        // Before the Yeast teardown: the release events destroyWebMidi emits route
        // through runtimes the bridge disposal is about to retire.
        destroyWebMidi();
        disposeYeastRealtimeBridge();
        const persisted = 'persisted' in event && event.persisted === true;
        if (!persisted) {
            // Attempt GC on window close. `cleanupUnusedFreezeFiles` stands down on its
            // own when the track store is not authoritative — see the guard there.
            cleanupUnusedFreezeFiles().catch((error: unknown) => {
                input.logger.warn('[PageLifecycle] Unused freeze-file cleanup failed on pagehide', error);
            });
        }
    }

    function handlePageShow(event: Event): void {
        if (disposed || !pageHidden) {
            return;
        }
        const persisted = 'persisted' in event && event.persisted === true;
        if (!persisted) {
            return;
        }
        pageHidden = false;
        disposeRealtimeProcessor = input.reattachWebMidiRealtimeProcessor();
        void initWebMidi();
        input.syncUnloadGuard();
    }

    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('pageshow', handlePageShow);

    return () => {
        if (disposed) {
            return;
        }
        disposed = true;
        window.removeEventListener('pagehide', handlePageHide);
        window.removeEventListener('pageshow', handlePageShow);
        if (!pageHidden) {
            disposeYeastRealtimeBridge();
        }
    };
}

/**
 * Installs page lifecycle teardown (`pagehide`), bfcache restore (`pageshow`),
 * and the dynamic web `beforeunload` guard when recording or persistence is active.
 */
export function installPageLifecycleHandlers(input: InstallPageLifecycleHandlersInput): () => void {
    const stopWindowVisibility = startWindowVisibilityObservation();
    const disposeExternalFileDropGuard = installExternalFileDropGuard();
    // Funnel otherwise-silent fire-and-forget promise rejections into the logger.
    const disposeGlobalErrorHandlers = registerGlobalErrorHandlers({ logger: input.logger });
    const unloadGuard = createWebUnloadGuard();
    const disposePageTransition = createPageTransitionLifecycle({
        ...input,
        syncUnloadGuard: unloadGuard.sync,
    });

    return () => {
        unloadGuard.dispose();
        disposePageTransition();
        stopWindowVisibility();
        disposeExternalFileDropGuard();
        disposeGlobalErrorHandlers();
    };
}
