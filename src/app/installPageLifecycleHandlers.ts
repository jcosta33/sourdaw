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

/**
 * Installs page lifecycle teardown (`pagehide`), bfcache restore (`pageshow`),
 * and the dynamic web `beforeunload` guard when recording or persistence is active.
 */
export function installPageLifecycleHandlers(input: InstallPageLifecycleHandlersInput): () => void {
    const stopWindowVisibility = startWindowVisibilityObservation();
    const disposeExternalFileDropGuard = installExternalFileDropGuard();
    // Funnel otherwise-silent fire-and-forget promise rejections into the logger.
    const disposeGlobalErrorHandlers = registerGlobalErrorHandlers({ logger: input.logger });

    let disposed = false;
    let pageHidden = false;
    let beforeUnloadAttached = false;
    let hmrReloading = false;
    let disposeRealtimeProcessor = input.disposeWebMidiRealtimeProcessor;

    function shouldGuardUnload(): boolean {
        return !isDesktopRuntime() && !hmrReloading && (isRecordingActive() || hasPendingBackgroundSave());
    }

    function handleBeforeUnload(event: BeforeUnloadEvent): void {
        if (!shouldGuardUnload()) {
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

    function syncBeforeUnloadGuard(): void {
        if (disposed) {
            return;
        }
        const guardRequired = shouldGuardUnload();
        if (guardRequired && !beforeUnloadAttached) {
            window.addEventListener('beforeunload', handleBeforeUnload);
            beforeUnloadAttached = true;
            return;
        }
        if (!guardRequired && beforeUnloadAttached) {
            window.removeEventListener('beforeunload', handleBeforeUnload);
            beforeUnloadAttached = false;
        }
    }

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
            cleanupUnusedFreezeFiles().catch(() => {});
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
        syncBeforeUnloadGuard();
    }

    function handleBeforeFullReload(): void {
        if (disposed) {
            return;
        }
        hmrReloading = true;
        syncBeforeUnloadGuard();
    }

    const unsubscribeTransport = transportStore.subscribe(syncBeforeUnloadGuard);
    const unsubscribeRecordingStart = recordingStartStore.subscribe(syncBeforeUnloadGuard);
    const unsubscribeLoopStation = loopStationStore.subscribe(syncBeforeUnloadGuard);
    const unsubscribeCrdtAutoSavePending = crdtAutoSavePendingStore.subscribe(syncBeforeUnloadGuard);

    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('pageshow', handlePageShow);
    syncBeforeUnloadGuard();
    import.meta.hot?.on('vite:beforeFullReload', handleBeforeFullReload);

    return () => {
        if (disposed) {
            return;
        }
        disposed = true;
        unsubscribeTransport();
        unsubscribeRecordingStart();
        unsubscribeLoopStation();
        unsubscribeCrdtAutoSavePending();
        if (beforeUnloadAttached) {
            window.removeEventListener('beforeunload', handleBeforeUnload);
            beforeUnloadAttached = false;
        }
        window.removeEventListener('pagehide', handlePageHide);
        window.removeEventListener('pageshow', handlePageShow);
        import.meta.hot?.off?.('vite:beforeFullReload', handleBeforeFullReload);
        stopWindowVisibility();
        disposeExternalFileDropGuard();
        disposeGlobalErrorHandlers();
        if (!pageHidden) {
            disposeYeastRealtimeBridge();
        }
    };
}
