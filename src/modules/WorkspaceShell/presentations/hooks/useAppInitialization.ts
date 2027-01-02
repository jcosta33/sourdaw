import { useEffect } from 'react';

import { logger } from '#/infra/logger/appLogger';
import { syncSoloModePreference } from '#/modules/Arrangement/useCases';
import {
    initializeAudioEngine,
    getAudioContext,
    setMasterGainValue,
    resumeEngine,
    syncAutoInputMonitoring,
    syncNativeTimelineSamples,
} from '#/modules/AudioEngine/useCases';
import { syncControlRoomMonitoring } from '#/modules/ControlRoom/useCases';
import { syncKneadToEngine } from '#/modules/Knead/useCases';
import { initWebMidi } from '#/modules/MIDI/useCases';
import { preferencesStore } from '#/modules/Preferences/stores';
import { projectLoadFailureStore, projectStore, type ProjectLoadFailureState } from '#/modules/Project/stores';
import {
    createProjectBackup,
    finishProjectLoading,
    getNewerProjectVersionMessage,
    getRecentProjects,
    isNewerProjectVersionError,
    reportProjectLoadFailure,
    saveProject,
    whenProjectIdentityTransitionDependenciesConfigured,
} from '#/modules/Project/useCases';
import { punchRecordingStore } from '#/modules/PunchRecording/stores';
import { restoreLibrary, seedFactoryLibrary } from '#/modules/SampleLibrary/useCases';
import { readLoopStationNativeLoopBusy } from '#/modules/SessionLauncher/stores';
import { registerProSynthInstruments } from '#/modules/Synth/useCases';
import {
    getTransportState,
    rearmNativeSessionAfterEngineRetire,
    syncTransportMapsToNativeSession,
} from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { hasShownFirstLoadHint } from '../../useCases/hasShownFirstLoadHint';
import { initProjectWorkingViewPersistence } from '../../useCases/initProjectWorkingViewPersistence';
import { markFirstLoadHintShown } from '../../useCases/markFirstLoadHintShown';
import { openBootProjectWithSafeStart } from '../../useCases/safeStart/openBootProjectWithSafeStart';
import { readSafeStartLaunchState } from '../../useCases/safeStart/readSafeStartLaunchState';
import { showSafeStartPrompt } from '../../useCases/safeStart/showSafeStartPrompt';

const FIRST_LOAD_HINT_DELAY_MS = 3000;

function canPrepareNativeTempoLoop(): boolean {
    return !punchRecordingStore.value?.enabled && !readLoopStationNativeLoopBusy();
}

function reportInitLoadFailure(message: string, fallbackProjectId?: string): void {
    if (projectLoadFailureStore.value !== null) {
        return;
    }
    const project = projectStore.value;
    let failedProjectId: string | undefined;
    if (project?.initialized) {
        failedProjectId = project.projectId;
    } else {
        failedProjectId = fallbackProjectId ?? getRecentProjects()[0]?.projectId;
    }
    const failure: ProjectLoadFailureState = {
        message,
        projectName: project?.name ?? 'Untitled Project',
    };
    if (failedProjectId) {
        failure.projectId = failedProjectId;
    }
    reportProjectLoadFailure(failure);
}

export const useAppInitialization = (): void => {
    useEffect(() => syncSoloModePreference(), []);
    useEffect(() => initProjectWorkingViewPersistence(), []);

    useEffect(() => {
        // syncKneadToEngine, syncTransportMapsToNativeSession,
        // rearmNativeSessionAfterEngineRetire, syncNativeTimelineSamples,
        // syncControlRoomMonitoring and syncAutoInputMonitoring
        // each subscribe to a store and return an unsubscribe. All are created
        // inside the async boot sequence, so we hold them in a closure and tear
        // them down on cleanup. `disposed` covers the race where the effect
        // unmounts before the async work registers the subscriptions — in that
        // case we unsubscribe as soon as they land.
        let unsubscribeKnead: (() => void) | null = null;
        let unsubscribeTransportMaps: (() => void) | null = null;
        let unsubscribeNativeRearm: (() => void) | null = null;
        let unsubscribeTimelineSamples: (() => void) | null = null;
        let unsubscribeControlRoomMonitoring: (() => void) | null = null;
        let unsubscribeAutoInputMonitoring: (() => void) | null = null;
        let disposed = false;
        let fallbackFailedProjectId: string | undefined;

        void (async () => {
            try {
                await initializeAudioEngine();
                unsubscribeKnead = syncKneadToEngine();
                unsubscribeTransportMaps = syncTransportMapsToNativeSession(canPrepareNativeTempoLoop);
                unsubscribeNativeRearm = rearmNativeSessionAfterEngineRetire();
                // Subscribed before `loadProject`, so the project's material
                // reaches the native sample pool as it lands rather than at
                // the first play gesture (#3068).
                unsubscribeTimelineSamples = syncNativeTimelineSamples();
                // Applies the monitoring state held at boot before the first
                // subscription fires, so a pre-boot toggle is not lost.
                unsubscribeControlRoomMonitoring = syncControlRoomMonitoring();
                if (disposed) {
                    unsubscribeKnead();
                    unsubscribeKnead = null;
                    unsubscribeTransportMaps();
                    unsubscribeTransportMaps = null;
                    unsubscribeNativeRearm();
                    unsubscribeNativeRearm = null;
                    unsubscribeTimelineSamples();
                    unsubscribeTimelineSamples = null;
                    unsubscribeControlRoomMonitoring();
                    unsubscribeControlRoomMonitoring = null;
                }
                const transport = getTransportState();
                if (transport) {
                    setMasterGainValue(transport.masterGain / 100);
                }
                void initWebMidi();
                registerProSynthInstruments();

                await whenProjectIdentityTransitionDependenciesConfigured();
                if (disposed) {
                    return;
                }
                // Bootstrap fills the committed-project access this subscribes
                // through in the same task that opens the gate above.
                unsubscribeAutoInputMonitoring = syncAutoInputMonitoring();
                const launchPrompt = await readSafeStartLaunchState();
                if (disposed) {
                    return;
                }
                if (launchPrompt !== null) {
                    showSafeStartPrompt(launchPrompt);
                    return;
                }
                const recentProject = getRecentProjects()[0];
                fallbackFailedProjectId = recentProject?.projectId;
                await openBootProjectWithSafeStart({
                    policy: { mode: 'normal' },
                    projectId: recentProject?.projectId,
                    projectName: recentProject?.name,
                    shouldContinue: () => !disposed,
                });
            } catch (error) {
                if (disposed) {
                    return;
                }
                if (isNewerProjectVersionError(error)) {
                    logger.warn('Refused newer project version during app initialization', error);
                    finishProjectLoading();
                    notifyUser(getNewerProjectVersionMessage(), 'error');
                    return;
                }
                logger.error(new Error('App initialization failed', { cause: error }));
                const message = 'App failed to load — please reload the page.';
                notifyUser(message, 'error');
                reportInitLoadFailure(message, fallbackFailedProjectId);
            }
        })();

        return () => {
            disposed = true;
            if (unsubscribeKnead) {
                unsubscribeKnead();
                unsubscribeKnead = null;
            }
            if (unsubscribeTransportMaps) {
                unsubscribeTransportMaps();
                unsubscribeTransportMaps = null;
            }
            if (unsubscribeNativeRearm) {
                unsubscribeNativeRearm();
                unsubscribeNativeRearm = null;
            }
            if (unsubscribeTimelineSamples) {
                unsubscribeTimelineSamples();
                unsubscribeTimelineSamples = null;
            }
            if (unsubscribeControlRoomMonitoring) {
                unsubscribeControlRoomMonitoring();
                unsubscribeControlRoomMonitoring = null;
            }
            if (unsubscribeAutoInputMonitoring) {
                unsubscribeAutoInputMonitoring();
                unsubscribeAutoInputMonitoring = null;
            }
        };
    }, []);

    useEffect(() => {
        // A trusted gesture is what unlocks a suspended AudioContext. These two
        // listeners used to be registered `{ once: true }`, which made unlocking
        // single-use (audit RT-8): a first-gesture resume failure auto-removed the
        // listener that fired, so the "click anywhere to try again" prompt had
        // nothing behind it, and once both had fired an OS-level suspend or audio
        // interrupt later in the session left the app silent with no way back
        // short of a reload. They now stay armed for the effect's lifetime and
        // re-resume on every suspend/interrupt cycle. `resumeEngine()` already
        // no-ops on a running context, so a gesture during normal playback costs
        // one state check.
        //
        // `requestMicPermission()` used to fire from here on the first gesture,
        // prompting every user for the microphone whether or not they ever
        // record. It is gone: the recording path acquires its own stream
        // (acquireSharedMediaStream -> getUserMedia), so the browser asks at
        // first actual record/monitor use instead of at first click.
        let resumeInFlight = false;
        const onGesture = (): void => {
            if (resumeInFlight) {
                return;
            }
            resumeInFlight = true;
            // `finally` before `catch` so the in-flight guard clears on both
            // outcomes and the chain still terminates in a handler.
            Promise.resolve(resumeEngine())
                .finally(() => {
                    resumeInFlight = false;
                })
                .catch((error: unknown) => {
                    logger.warn(new Error('Audio engine resume failed on user gesture', { cause: error }));
                    notifyUser('Audio could not start — click anywhere to try again.', 'warning');
                });
        };
        window.addEventListener('click', onGesture);
        window.addEventListener('keydown', onGesture);
        return () => {
            window.removeEventListener('click', onGesture);
            window.removeEventListener('keydown', onGesture);
        };
    }, []);

    useEffect(() => {
        // Fire-and-forget best-effort library restore at mount; the seed step
        // already reports its own failures and there is no caller to await.
        void (async () => {
            if ((await restoreLibrary()) !== 'restored') {
                return;
            }
            try {
                await seedFactoryLibrary(getAudioContext());
            } catch (error) {
                logger.error(new Error('Factory library seed failed', { cause: error }));
            }
        })();
    }, []);

    useEffect(() => {
        // Autosave cadence and on/off are governed by the user's preferences. The
        // "Auto Save" toggle and the interval field both exist and are validated;
        // gate the timer on them so toggling the control actually stops/starts
        // autosave and changing the interval re-arms at the new cadence. We
        // re-read on every preferences change rather than capturing once.
        let interval: ReturnType<typeof setInterval> | null = null;
        let saveInFlight = false;
        let savePending = false;
        let disposed = false;

        const runAutosave = async (): Promise<void> => {
            if (saveInFlight) {
                savePending = true;
                return;
            }

            const enabled = preferencesStore.value?.autoSave ?? true;
            const requiresSnapshot = projectStore.value?.dirty === true;
            const projectIsLoading = projectStore.value?.loading === true;
            const transportIsPlaying = getTransportState()?.isPlaying === true;
            if (!enabled || !requiresSnapshot || projectIsLoading || transportIsPlaying) {
                return;
            }

            saveInFlight = true;
            let saved = false;
            try {
                saved = await saveProject();
            } finally {
                saveInFlight = false;
                if (savePending && !disposed) {
                    savePending = false;
                    if (saved) {
                        void runAutosave();
                    }
                }
            }
        };

        const applyAutosaveSchedule = (): void => {
            if (interval !== null) {
                clearInterval(interval);
                interval = null;
            }
            const prefs = preferencesStore.value;
            const enabled = prefs?.autoSave ?? true;
            if (!enabled) {
                return;
            }
            const intervalMs = prefs?.autoSaveIntervalMs ?? 30_000;
            interval = setInterval(() => {
                // saveProject reports full-snapshot failures to the user.
                void runAutosave();
            }, intervalMs);
        };

        applyAutosaveSchedule();
        const unsubscribe = preferencesStore.subscribe(applyAutosaveSchedule);
        return () => {
            disposed = true;
            if (interval !== null) {
                clearInterval(interval);
            }
            unsubscribe();
        };
    }, []);

    useEffect(() => {
        let interval: ReturnType<typeof setInterval> | null = null;
        let backupInFlight = false;
        let disposed = false;
        let activeEnabled: boolean | null = null;
        let activeIntervalMs: number | null = null;

        const canRunAutoBackup = (
            prefs: typeof preferencesStore.value,
            project: typeof projectStore.value
        ): boolean => {
            const enabled = prefs?.autoBackupEnabled ?? true;
            if (!enabled || !project?.projectId) {
                return false;
            }
            if (
                project.loading === true ||
                project.identityMigrationPending === true ||
                project.initialized === false
            ) {
                return false;
            }
            return getTransportState()?.isRecording !== true;
        };

        const runAutoBackup = async (): Promise<void> => {
            if (backupInFlight || disposed) {
                return;
            }

            const prefs = preferencesStore.value;
            if (!canRunAutoBackup(prefs, projectStore.value)) {
                return;
            }

            backupInFlight = true;
            try {
                await createProjectBackup({ maxCount: prefs?.autoBackupMaxCount ?? 10 });
            } catch (error) {
                logger.warn('[useAppInitialization] Automatic project backup tick failed:', error);
            } finally {
                backupInFlight = false;
            }
        };

        const applyAutoBackupSchedule = (): void => {
            const prefs = preferencesStore.value;
            const enabled = prefs?.autoBackupEnabled ?? true;
            const intervalMs = prefs?.autoBackupIntervalMs ?? 300_000;
            if (enabled === activeEnabled && intervalMs === activeIntervalMs) {
                return;
            }

            activeEnabled = enabled;
            activeIntervalMs = intervalMs;
            if (interval !== null) {
                clearInterval(interval);
                interval = null;
            }
            if (!enabled) {
                return;
            }
            interval = setInterval(() => {
                void runAutoBackup();
            }, intervalMs);
        };

        applyAutoBackupSchedule();
        const unsubscribe = preferencesStore.subscribe(applyAutoBackupSchedule);
        return () => {
            disposed = true;
            if (interval !== null) {
                clearInterval(interval);
            }
            unsubscribe();
        };
    }, []);

    useEffect(() => {
        const alreadyShown = hasShownFirstLoadHint();
        if (alreadyShown) {
            return undefined;
        }

        const timeout = setTimeout(() => {
            notifyUser('Press ? for shortcuts · Cmd/Ctrl+K to search commands', 'info');
            markFirstLoadHintShown();
        }, FIRST_LOAD_HINT_DELAY_MS);

        return () => clearTimeout(timeout);
    }, []);
};
