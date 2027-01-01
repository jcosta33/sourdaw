import { act, renderHook, waitFor } from '@testing-library/react';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import { syncSoloModePreference } from '#/modules/Arrangement/useCases';
import {
    initializeAudioEngine,
    getAudioContext,
    resumeEngine,
    requestMicPermission,
    syncAutoInputMonitoring,
    syncNativeTimelineSamples,
} from '#/modules/AudioEngine/useCases';
import { syncControlRoomMonitoring } from '#/modules/ControlRoom/useCases';
import { syncKneadToEngine } from '#/modules/Knead/useCases';
import { initWebMidi } from '#/modules/MIDI/useCases';
import {
    createProjectBackup,
    finishProjectLoading,
    getNewerProjectVersionMessage,
    getRecentProjects,
    isNewerProjectVersionError,
    loadProject,
    reportProjectLoadFailure,
    saveProject,
} from '#/modules/Project/useCases';
import { punchRecordingStore } from '#/modules/PunchRecording/stores';
import { restoreLibrary, seedFactoryLibrary } from '#/modules/SampleLibrary/useCases';
import { loopStationStore } from '#/modules/SessionLauncher/stores';
import { syncTransportMapsToNativeSession } from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { useAppInitialization } from '../useAppInitialization';

const projectStoreMock = vi.hoisted(() => ({
    current: null as Record<string, unknown> | null,
    set: vi.fn(),
}));
const projectLoadFailureMock = vi.hoisted(() => ({
    current: null as { message: string; projectName: string; projectId?: string } | null,
    set: vi.fn(),
}));
const transportStateMock = vi.hoisted(() => ({
    current: null as { isPlaying: boolean; isRecording?: boolean } | null,
}));
// The hook fans out into the whole app boot sequence; every collaborator is
// stubbed so the test can isolate the user-gesture effect: `resumeEngine()` is
// consumed with its rejection handled rather than left fire-and-forget. Async
// members resolve so the mount effect's `await` chain settles without throwing.
vi.mock('#/infra/logger/appLogger', () => ({
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('#/modules/AudioEngine/useCases', () => ({
    initializeAudioEngine: vi.fn().mockResolvedValue(undefined),
    getAudioContext: vi.fn(() => ({})),
    setMasterGainValue: vi.fn(),
    resumeEngine: vi.fn(),
    requestMicPermission: vi.fn().mockResolvedValue(undefined),
    // Returns an unsubscribe, like its two siblings below: the boot sequence
    // calls it and holds what it returns, so a stub returning `undefined` makes
    // the whole sequence throw into the catch and every later step — including
    // `loadProject` — never runs.
    syncNativeTimelineSamples: vi.fn(() => vi.fn()),
    syncAutoInputMonitoring: vi.fn(() => vi.fn()),
    cacheAudioBuffer: vi.fn(),
    getCachedAudioBuffer: vi.fn(),
    restoreUnpinnedAudioBuffersFromIdb: vi.fn(async () => ({ absentIds: [], release: () => {} })),
}));
vi.mock('#/modules/ControlRoom/useCases', () => ({
    syncControlRoomMonitoring: vi.fn(() => vi.fn()),
}));
vi.mock('#/modules/MIDI/useCases', () => ({
    initWebMidi: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('#/modules/Knead/useCases', () => ({ syncKneadToEngine: vi.fn() }));
vi.mock('#/modules/Project/stores', () => ({
    projectStore: {
        get value(): Record<string, unknown> | null {
            return projectStoreMock.current;
        },
        set: projectStoreMock.set,
    },
    projectLoadFailureStore: {
        get value() {
            return projectLoadFailureMock.current;
        },
        set: projectLoadFailureMock.set,
    },
}));
const identityTransitionReady = vi.hoisted(() => {
    let release: (() => void) | undefined;
    return {
        hold(): void {
            this.ready = new Promise<void>((resolve) => {
                release = resolve;
            });
        },
        release(): void {
            release?.();
            this.ready = Promise.resolve();
        },
        reset(): void {
            this.ready = Promise.resolve();
            release = undefined;
        },
        fail(reason: unknown): void {
            this.ready = Promise.reject(reason);
            void this.ready.catch(() => undefined);
        },
        ready: Promise.resolve(),
    };
});

vi.mock('#/modules/Project/useCases', () => ({
    createProjectBackup: vi.fn().mockResolvedValue({ status: 'skipped', reason: 'unchanged' }),
    getNewerProjectVersionMessage: vi.fn(
        () => 'This project was made with a newer version of Sourdaw. Reload the page to update and open it.'
    ),
    getRecentProjects: vi.fn(() => []),
    isNewerProjectVersionError: vi.fn(() => false),
    loadProject: vi.fn().mockResolvedValue(undefined),
    finishProjectLoading: vi.fn(),
    reportProjectLoadFailure: vi.fn(),
    saveProject: vi.fn(),
    whenProjectIdentityTransitionDependenciesConfigured: () => identityTransitionReady.ready,
}));
vi.mock('#/modules/SampleLibrary/useCases', () => ({
    restoreLibrary: vi.fn().mockResolvedValue('restored'),
    seedFactoryLibrary: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('#/modules/FactorySynthesis/useCases', () => ({
    FACTORY_LIBRARY_ROOT_ID: 'factory-root',
    FACTORY_SEED_FLAG_KEY: 'test:factory-seeded',
    renderFactorySamples: vi.fn(async () => [
        {
            id: 'factory-sample',
            name: 'Factory',
            category: 'drums',
            tags: [],
            buffer: { length: 8, numberOfChannels: 1, duration: 8 / 44100, sampleRate: 44100 },
        },
    ]),
}));
vi.mock('#/modules/Synth/useCases', () => ({ registerProSynthInstruments: vi.fn() }));
vi.mock('#/modules/Transport/useCases', () => ({
    preferencesSeededTransportState: vi.fn(),
    ensureTrackStrips: vi.fn(),
    getTransportState: vi.fn(() => transportStateMock.current),
    rearmNativeSessionAfterEngineRetire: vi.fn(() => vi.fn()),
    syncTransportMapsToNativeSession: vi.fn(() => vi.fn()),
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));
// The projection itself is Arrangement's; this test owns only the wiring: the
// hook starts the sync on mount and disposes it on unmount.
const soloModeSync = vi.hoisted(() => ({ unsubscribe: vi.fn() }));
vi.mock('#/modules/Arrangement/useCases', () => ({
    syncSoloModePreference: vi.fn(() => soloModeSync.unsubscribe),
}));
const projectWorkingViewPersistence = vi.hoisted(() => ({ unsubscribe: vi.fn() }));
vi.mock('#/modules/WorkspaceShell/useCases/initProjectWorkingViewPersistence', () => ({
    initProjectWorkingViewPersistence: vi.fn(() => projectWorkingViewPersistence.unsubscribe),
}));
const mockPreferencesValueHolder: { current: Record<string, unknown> | null } = { current: { uiScale: 1 } };
const preferenceListeners = vi.hoisted(() => new Set<() => void>());
// Mock the preferences store the hook imports, so the mock actually intercepts it.
vi.mock('#/modules/Preferences/stores', () => ({
    preferencesStore: {
        get value(): Record<string, unknown> | null {
            return mockPreferencesValueHolder.current;
        },
        subscribe: vi.fn((listener: () => void) => {
            preferenceListeners.add(listener);
            return () => preferenceListeners.delete(listener);
        }),
    },
}));

beforeEach(() => {
    transportStateMock.current = null;
    preferenceListeners.clear();
    identityTransitionReady.reset();
});

describe('useAppInitialization — solo mode preference sync', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockPreferencesValueHolder.current = { uiScale: 1, soloMode: 'pfl', autoSave: false };
        try {
            localStorage.setItem('wd:first-load-hint-shown', '1');
        } catch {
            // localStorage may be unavailable in the test environment
        }
    });

    it('starts the sync once on mount, disposes it on unmount, and starts it again on remount', () => {
        const { rerender, unmount } = renderHook(() => useAppInitialization());
        expect(syncSoloModePreference).toHaveBeenCalledTimes(1);

        rerender();
        expect(syncSoloModePreference).toHaveBeenCalledTimes(1);
        expect(soloModeSync.unsubscribe).not.toHaveBeenCalled();

        unmount();
        expect(soloModeSync.unsubscribe).toHaveBeenCalledTimes(1);

        const remounted = renderHook(() => useAppInitialization());
        expect(syncSoloModePreference).toHaveBeenCalledTimes(2);
        remounted.unmount();
        expect(soloModeSync.unsubscribe).toHaveBeenCalledTimes(2);
    });
});

describe('useAppInitialization — first-gesture engine resume', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        projectStoreMock.current = null;
        vi.mocked(resumeEngine).mockResolvedValue(undefined);
        vi.mocked(requestMicPermission).mockResolvedValue(false);
        try {
            localStorage.setItem('wd:first-load-hint-shown', '1');
        } catch {
            // ignore: localStorage may be unavailable
        }
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('resumes the engine on the first user gesture', () => {
        renderHook(() => useAppInitialization());

        window.dispatchEvent(new MouseEvent('click'));

        expect(resumeEngine).toHaveBeenCalledTimes(1);
    });

    it('warns the user when the first-gesture resume rejects instead of swallowing it', async () => {
        vi.mocked(resumeEngine).mockRejectedValue(new Error('resume blocked'));

        renderHook(() => useAppInitialization());
        window.dispatchEvent(new MouseEvent('click'));

        // A `void resumeEngine()` would discard the rejection; the catch surfaces
        // the failure to the user.
        await vi.waitFor(() => {
            expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('Audio'), 'warning');
        });
    });

    // The unlock listeners must stay armed after a failed resume, so a second
    // gesture can retry.
    it('re-arms after a failed resume so a second gesture can retry', async () => {
        vi.mocked(resumeEngine).mockRejectedValueOnce(new Error('resume blocked')).mockResolvedValue(undefined);

        renderHook(() => useAppInitialization());
        window.dispatchEvent(new MouseEvent('click'));

        await vi.waitFor(() => {
            expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('Audio'), 'warning');
        });

        // The prompt says "click anywhere to try again", so the second click must
        // actually retry.
        window.dispatchEvent(new MouseEvent('click'));

        await vi.waitFor(() => {
            expect(resumeEngine).toHaveBeenCalledTimes(2);
        });
    });

    it('resumes again on a later gesture after a suspend/interrupt cycle', async () => {
        // The handler drops a gesture while a resume is still in flight, and the
        // guard clears in a `finally` microtask — so settle the chain between
        // cycles rather than dispatching straight after the call-count assertion.
        const settleResume = () => new Promise((resolve) => setTimeout(resolve, 0));

        renderHook(() => useAppInitialization());

        window.dispatchEvent(new MouseEvent('click'));
        await settleResume();
        expect(resumeEngine).toHaveBeenCalledTimes(1);

        // An OS-level interrupt or an explicit suspend later in the session leaves
        // the context suspended again; the next gesture has to unlock it. Once both
        // one-shot listeners had fired, nothing remained armed to do that.
        window.dispatchEvent(new MouseEvent('click'));
        await settleResume();
        expect(resumeEngine).toHaveBeenCalledTimes(2);

        window.dispatchEvent(new KeyboardEvent('keydown'));
        await settleResume();
        expect(resumeEngine).toHaveBeenCalledTimes(3);
    });

    it('collapses a rapid double gesture into a single in-flight resume', async () => {
        let releaseResume = (): void => {};
        vi.mocked(resumeEngine).mockReturnValue(
            new Promise<void>((resolve) => {
                releaseResume = () => resolve();
            })
        );

        renderHook(() => useAppInitialization());
        window.dispatchEvent(new MouseEvent('click'));
        window.dispatchEvent(new MouseEvent('click'));

        expect(resumeEngine).toHaveBeenCalledTimes(1);

        releaseResume();
        await vi.waitFor(() => {
            expect(notifyUser).not.toHaveBeenCalledWith(expect.stringContaining('Audio'), 'warning');
        });
    });

    it('does not prompt for the microphone on a gesture', () => {
        renderHook(() => useAppInitialization());

        window.dispatchEvent(new MouseEvent('click'));

        // The microphone prompt must not fire on a gesture: the recording path
        // acquires its own stream, so the browser asks at first actual
        // record/monitor use instead.
        expect(requestMicPermission).not.toHaveBeenCalled();
    });

    it('stops resuming on gestures after unmount', async () => {
        const { unmount } = renderHook(() => useAppInitialization());

        window.dispatchEvent(new MouseEvent('click'));
        await vi.waitFor(() => {
            expect(resumeEngine).toHaveBeenCalledTimes(1);
        });

        unmount();
        window.dispatchEvent(new MouseEvent('click'));
        window.dispatchEvent(new KeyboardEvent('keydown'));

        expect(resumeEngine).toHaveBeenCalledTimes(1);
    });
});

describe('useAppInitialization — knead engine subscription teardown', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        projectStoreMock.current = null;
        vi.mocked(resumeEngine).mockResolvedValue(undefined);
        vi.mocked(requestMicPermission).mockResolvedValue(false);
        try {
            localStorage.setItem('wd:first-load-hint-shown', '1');
        } catch {
            // ignore: localStorage may be unavailable
        }
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('unsubscribes the knead→engine sync on unmount instead of leaking the subscription', async () => {
        // The mount effect must capture the unsubscribe returned by
        // syncKneadToEngine() and call it from its cleanup; otherwise the
        // kneadStore/trackStore subscribers accumulate on every remount/HMR.
        const unsubscribe = vi.fn();
        vi.mocked(syncKneadToEngine).mockReturnValue(unsubscribe);

        const { unmount } = renderHook(() => useAppInitialization());

        // The subscription is registered inside the async boot sequence; wait for
        // it to land before tearing down.
        await waitFor(() => {
            expect(syncKneadToEngine).toHaveBeenCalledTimes(1);
        });
        expect(unsubscribe).not.toHaveBeenCalled();

        unmount();

        expect(unsubscribe).toHaveBeenCalledTimes(1);
    });

    it('unsubscribes the transport-maps→native-session sync on unmount instead of leaking the subscription', async () => {
        const unsubscribe = vi.fn();
        vi.mocked(syncTransportMapsToNativeSession).mockReturnValue(unsubscribe);

        const { unmount } = renderHook(() => useAppInitialization());

        await waitFor(() => {
            expect(syncTransportMapsToNativeSession).toHaveBeenCalledTimes(1);
        });
        expect(unsubscribe).not.toHaveBeenCalled();

        unmount();

        expect(unsubscribe).toHaveBeenCalledTimes(1);
    });

    it('passes a live punch and loop-station eligibility reader to transport sync', async () => {
        const punch = punchRecordingStore.value;
        const station = loopStationStore.value;
        if (!punch || !station) {
            throw new Error('Expected recording stores');
        }
        const { unmount } = renderHook(() => useAppInitialization());
        try {
            await waitFor(() => expect(syncTransportMapsToNativeSession).toHaveBeenCalledTimes(1));
            const read = vi.mocked(syncTransportMapsToNativeSession).mock.calls[0]?.[0];
            if (!read) {
                throw new Error('Missing native tempo loop eligibility');
            }
            punchRecordingStore.set({ ...punch, enabled: false });
            loopStationStore.set({ ...station, armed: false, slots: [] });
            expect(read()).toBe(true);
            punchRecordingStore.set({ ...punch, enabled: true });
            expect(read()).toBe(false);
            punchRecordingStore.set({ ...punch, enabled: false });
            loopStationStore.set({ ...station, armed: true, syncToTransport: true, slots: [] });
            expect(read()).toBe(false);
            loopStationStore.set({ ...station, armed: false, slots: [] });
            expect(read()).toBe(true);
        } finally {
            punchRecordingStore.set(punch);
            loopStationStore.set(station);
            unmount();
        }
    });

    it('unsubscribes the native timeline sample sync on unmount instead of leaking the subscription', async () => {
        // The third store subscription the boot sequence opens. It has the same
        // shape as its two siblings above: the trackStore subscriber would
        // accumulate on every remount and HMR without its cleanup.
        const unsubscribe = vi.fn();
        vi.mocked(syncNativeTimelineSamples).mockReturnValue(unsubscribe);

        const { unmount } = renderHook(() => useAppInitialization());

        await waitFor(() => {
            expect(syncNativeTimelineSamples).toHaveBeenCalledTimes(1);
        });
        expect(unsubscribe).not.toHaveBeenCalled();

        unmount();

        expect(unsubscribe).toHaveBeenCalledTimes(1);
    });

    it('subscribes control-room monitoring exactly once at boot', async () => {
        // Without the boot subscription the monitoring state held at boot never
        // reaches the engine and later toggles are not forwarded.
        const unsubscribe = vi.fn();
        vi.mocked(syncControlRoomMonitoring).mockReturnValue(unsubscribe);

        renderHook(() => useAppInitialization());

        await waitFor(() => {
            expect(syncControlRoomMonitoring).toHaveBeenCalledTimes(1);
        });
        expect(unsubscribe).not.toHaveBeenCalled();
    });

    it('releases the control-room monitoring subscription on unmount', async () => {
        // Without the cleanup its subscribers accumulate on every remount and HMR.
        const unsubscribe = vi.fn();
        vi.mocked(syncControlRoomMonitoring).mockReturnValue(unsubscribe);

        const { unmount } = renderHook(() => useAppInitialization());
        await waitFor(() => {
            expect(syncControlRoomMonitoring).toHaveBeenCalledTimes(1);
        });

        unmount();

        expect(unsubscribe).toHaveBeenCalledTimes(1);
    });

    it('subscribes Auto input monitoring at boot and unsubscribes it on unmount', async () => {
        // Without the boot subscription no track or transport publication ever
        // reaches the Auto monitoring owner, so an armed Auto track would never
        // be heard; without the cleanup its subscribers accumulate on every
        // remount and HMR.
        const unsubscribe = vi.fn();
        vi.mocked(syncAutoInputMonitoring).mockReturnValue(unsubscribe);

        const { unmount } = renderHook(() => useAppInitialization());

        await waitFor(() => {
            expect(syncAutoInputMonitoring).toHaveBeenCalledTimes(1);
        });
        expect(unsubscribe).not.toHaveBeenCalled();

        unmount();

        expect(unsubscribe).toHaveBeenCalledTimes(1);
    });

    it('subscribes Auto input monitoring only after bootstrap opens the identity-transition gate', async () => {
        // The Auto owner subscribes through the committed-project access port,
        // which bootstrap fills in the same task that opens this gate; an
        // earlier subscription reads the port before it is filled.
        identityTransitionReady.hold();

        renderHook(() => useAppInitialization());

        await waitFor(() => {
            expect(syncControlRoomMonitoring).toHaveBeenCalledOnce();
        });
        expect(syncAutoInputMonitoring).not.toHaveBeenCalled();

        identityTransitionReady.release();

        await waitFor(() => {
            expect(loadProject).toHaveBeenCalledOnce();
        });
        expect(syncAutoInputMonitoring).toHaveBeenCalledOnce();
        expect(vi.mocked(syncAutoInputMonitoring).mock.invocationCallOrder[0]).toBeLessThan(
            vi.mocked(loadProject).mock.invocationCallOrder[0] ?? 0
        );
    });

    it('never subscribes Auto input monitoring for a hook unmounted while the gate was held', async () => {
        // A subscription made after cleanup has run is never released. The
        // second, mounted hook awaits the same gate after the unmounted one,
        // so its project load shows the unmounted hook's continuation has run.
        identityTransitionReady.hold();

        const unmounted = renderHook(() => useAppInitialization());
        await waitFor(() => {
            expect(syncControlRoomMonitoring).toHaveBeenCalledOnce();
        });
        unmounted.unmount();

        renderHook(() => useAppInitialization());
        await waitFor(() => {
            expect(syncControlRoomMonitoring).toHaveBeenCalledTimes(2);
        });

        identityTransitionReady.release();

        await waitFor(() => {
            expect(loadProject).toHaveBeenCalled();
        });
        expect(loadProject).toHaveBeenCalledOnce();
        expect(syncAutoInputMonitoring).toHaveBeenCalledOnce();
    });
});

describe('useAppInitialization — autosave governed by preferences', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        projectStoreMock.current = null;
        vi.useFakeTimers();
        vi.mocked(resumeEngine).mockResolvedValue(undefined);
        vi.mocked(requestMicPermission).mockResolvedValue(false);
        vi.mocked(saveProject).mockResolvedValue(true);
        mockPreferencesValueHolder.current = { uiScale: 1, autoSave: true, autoSaveIntervalMs: 30_000 };
        try {
            localStorage.setItem('wd:first-load-hint-shown', '1');
        } catch {
            // ignore: localStorage may be unavailable
        }
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        if (typeof localStorage !== 'undefined') {
            localStorage.removeItem('wd:first-load-hint-shown');
        }
    });

    it('does NOT persist when the autoSave preference is disabled', () => {
        // The "Auto Save" toggle must actually stop autosave: with autoSave:false
        // the 30s interval must never call saveProject.
        mockPreferencesValueHolder.current = { uiScale: 1, autoSave: false, autoSaveIntervalMs: 30_000 };

        renderHook(() => useAppInitialization());

        vi.advanceTimersByTime(90_000);

        expect(saveProject).not.toHaveBeenCalled();
    });

    it('fires saveProject on the preference-configured interval when autoSave is enabled', async () => {
        mockPreferencesValueHolder.current = { uiScale: 1, autoSave: true, autoSaveIntervalMs: 10_000 };
        projectStoreMock.current = { dirty: true };

        renderHook(() => useAppInitialization());

        await vi.advanceTimersByTimeAsync(10_000);
        expect(saveProject).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(20_000);
        expect(saveProject).toHaveBeenCalledTimes(3);
    });

    it('stops, starts, and re-arms autosave when preferences change mid-session', async () => {
        mockPreferencesValueHolder.current = { uiScale: 1, autoSave: false, autoSaveIntervalMs: 30_000 };
        projectStoreMock.current = { dirty: true };
        renderHook(() => useAppInitialization());

        await vi.advanceTimersByTimeAsync(60_000);
        expect(saveProject).not.toHaveBeenCalled();

        mockPreferencesValueHolder.current = { uiScale: 1, autoSave: true, autoSaveIntervalMs: 30_000 };
        act(() => {
            for (const listener of preferenceListeners) {
                listener();
            }
        });
        await vi.advanceTimersByTimeAsync(29_999);
        expect(saveProject).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(saveProject).toHaveBeenCalledOnce();

        mockPreferencesValueHolder.current = { uiScale: 1, autoSave: true, autoSaveIntervalMs: 60_000 };
        act(() => {
            for (const listener of preferenceListeners) {
                listener();
            }
        });
        await vi.advanceTimersByTimeAsync(59_999);
        expect(saveProject).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1);
        expect(saveProject).toHaveBeenCalledTimes(2);

        mockPreferencesValueHolder.current = { uiScale: 1, autoSave: false, autoSaveIntervalMs: 60_000 };
        act(() => {
            for (const listener of preferenceListeners) {
                listener();
            }
        });
        await vi.advanceTimersByTimeAsync(120_000);
        expect(saveProject).toHaveBeenCalledTimes(2);
    });

    it('coalesces ticks while a project snapshot is still being saved', async () => {
        let finishFirstSave: ((saved: boolean) => void) | undefined;
        const firstSave = new Promise<boolean>((resolve) => {
            finishFirstSave = resolve;
        });
        vi.mocked(saveProject).mockReturnValueOnce(firstSave);
        mockPreferencesValueHolder.current = { uiScale: 1, autoSave: true, autoSaveIntervalMs: 10_000 };
        projectStoreMock.current = { dirty: true };
        renderHook(() => useAppInitialization());

        vi.advanceTimersByTime(30_000);
        expect(saveProject).toHaveBeenCalledOnce();

        await act(async () => {
            finishFirstSave?.(true);
            await firstSave;
        });

        expect(saveProject).toHaveBeenCalledTimes(2);
    });

    it('waits for the configured cadence after a pending autosave fails', async () => {
        let finishFirstSave: ((saved: boolean) => void) | undefined;
        const firstSave = new Promise<boolean>((resolve) => {
            finishFirstSave = resolve;
        });
        vi.mocked(saveProject).mockReturnValueOnce(firstSave);
        mockPreferencesValueHolder.current = { uiScale: 1, autoSave: true, autoSaveIntervalMs: 10_000 };
        projectStoreMock.current = { dirty: true };
        renderHook(() => useAppInitialization());

        vi.advanceTimersByTime(30_000);
        expect(saveProject).toHaveBeenCalledOnce();

        await act(async () => {
            finishFirstSave?.(false);
            await firstSave;
        });
        expect(saveProject).toHaveBeenCalledOnce();

        await vi.advanceTimersByTimeAsync(9_999);
        expect(saveProject).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1);
        expect(saveProject).toHaveBeenCalledTimes(2);
    });

    it('does not rebuild a full project snapshot while the project is clean', () => {
        mockPreferencesValueHolder.current = { uiScale: 1, autoSave: true, autoSaveIntervalMs: 10_000 };
        projectStoreMock.current = { dirty: false };

        renderHook(() => useAppInitialization());

        vi.advanceTimersByTime(30_000);

        expect(saveProject).not.toHaveBeenCalled();
    });

    it('defers the full project snapshot until transport stops', () => {
        mockPreferencesValueHolder.current = { uiScale: 1, autoSave: true, autoSaveIntervalMs: 10_000 };
        projectStoreMock.current = { dirty: true };
        transportStateMock.current = { isPlaying: true };

        renderHook(() => useAppInitialization());

        vi.advanceTimersByTime(30_000);

        expect(saveProject).not.toHaveBeenCalled();

        transportStateMock.current = { isPlaying: false };
        vi.advanceTimersByTime(10_000);

        expect(saveProject).toHaveBeenCalledTimes(1);
    });

    it('defers autosave while project authority is being replaced', () => {
        mockPreferencesValueHolder.current = { uiScale: 1, autoSave: true, autoSaveIntervalMs: 10_000 };
        projectStoreMock.current = { dirty: true, loading: true };
        renderHook(() => useAppInitialization());

        vi.advanceTimersByTime(30_000);
        expect(saveProject).not.toHaveBeenCalled();

        projectStoreMock.current = { dirty: true, loading: false };
        vi.advanceTimersByTime(10_000);
        expect(saveProject).toHaveBeenCalledOnce();
    });
});

describe('useAppInitialization — Project loading boundary', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        projectLoadFailureMock.current = null;
        projectStoreMock.current = {
            name: 'Untitled Project',
            loading: true,
            initialized: true,
        };
        vi.mocked(resumeEngine).mockResolvedValue(undefined);
        vi.mocked(requestMicPermission).mockResolvedValue(false);
        try {
            localStorage.setItem('wd:first-load-hint-shown', '1');
        } catch {
            // ignore: localStorage may be unavailable
        }
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('uses the project loader as the authoritative read after storage becomes empty', async () => {
        vi.mocked(loadProject).mockResolvedValueOnce(false);

        renderHook(() => useAppInitialization());

        await waitFor(() => {
            expect(loadProject).toHaveBeenCalledTimes(1);
        });
        expect(finishProjectLoading).not.toHaveBeenCalled();
        expect(projectStoreMock.set).not.toHaveBeenCalled();
    });

    it('clears loading and notifies without backup recovery when boot load rejects with a newer-version error', async () => {
        const newerError = new Error('Project document version 99 requires a newer version of Sourdaw');
        vi.mocked(loadProject).mockRejectedValueOnce(newerError);
        vi.mocked(isNewerProjectVersionError).mockImplementation((err: unknown) => err === newerError);

        renderHook(() => useAppInitialization());

        await waitFor(() => {
            expect(finishProjectLoading).toHaveBeenCalledOnce();
        });
        expect(notifyUser).toHaveBeenCalledWith(getNewerProjectVersionMessage(), 'error');
        expect(reportProjectLoadFailure).not.toHaveBeenCalled();
    });

    it('uses the same authoritative load path for valid persisted startup', async () => {
        renderHook(() => useAppInitialization());

        await waitFor(() => {
            expect(loadProject).toHaveBeenCalledTimes(1);
        });
        expect(finishProjectLoading).not.toHaveBeenCalled();
        expect(projectStoreMock.set).not.toHaveBeenCalled();
    });

    it('clears loading and notifies without backup recovery when boot load rejects with a newer-version error', async () => {
        const newerError = new Error('Project document version 99 requires a newer version of Sourdaw');
        vi.mocked(loadProject).mockRejectedValueOnce(newerError);
        vi.mocked(isNewerProjectVersionError).mockImplementation((err: unknown) => err === newerError);

        renderHook(() => useAppInitialization());

        await waitFor(() => {
            expect(finishProjectLoading).toHaveBeenCalledOnce();
        });
        expect(notifyUser).toHaveBeenCalledWith(getNewerProjectVersionMessage(), 'error');
        expect(reportProjectLoadFailure).not.toHaveBeenCalled();
    });

    it('revokes a disposed load attempt while allowing a remount to restore the saved session', async () => {
        const firstLoad = Promise.withResolvers<boolean>();
        vi.mocked(loadProject).mockReturnValueOnce(firstLoad.promise);
        const first = renderHook(() => useAppInitialization());
        await waitFor(() => expect(loadProject).toHaveBeenCalledOnce());
        const firstAuthority = vi.mocked(loadProject).mock.calls[0]?.[0]?.shouldContinue;
        expect(firstAuthority?.()).toBe(true);
        first.unmount();
        expect(firstAuthority?.()).toBe(false);
        const second = renderHook(() => useAppInitialization());
        await waitFor(() => expect(loadProject).toHaveBeenCalledTimes(2));
        const secondAuthority = vi.mocked(loadProject).mock.calls[1]?.[0]?.shouldContinue;
        expect(secondAuthority?.()).toBe(true);
        firstLoad.resolve(false);
        await firstLoad.promise;
        expect(firstAuthority?.()).toBe(false);
        expect(secondAuthority?.()).toBe(true);
        second.unmount();
        expect(secondAuthority?.()).toBe(false);
    });

    it('does not load a project while identity-transition configuration is withheld', async () => {
        identityTransitionReady.hold();

        renderHook(() => useAppInitialization());

        await waitFor(() => {
            expect(initializeAudioEngine).toHaveBeenCalledOnce();
        });
        expect(loadProject).not.toHaveBeenCalled();

        identityTransitionReady.release();

        await waitFor(() => {
            expect(loadProject).toHaveBeenCalledTimes(1);
        });
    });

    it('starts live MIDI input while identity-transition configuration is still pending', async () => {
        identityTransitionReady.hold();

        renderHook(() => useAppInitialization());

        await waitFor(() => {
            expect(initWebMidi).toHaveBeenCalledTimes(1);
        });
        expect(loadProject).not.toHaveBeenCalled();

        identityTransitionReady.release();

        await waitFor(() => {
            expect(loadProject).toHaveBeenCalledTimes(1);
        });
        expect(initWebMidi).toHaveBeenCalledTimes(1);
    });

    it('toasts when identity-transition configuration fails closed', async () => {
        identityTransitionReady.fail(new Error('bootstrap chunk failed'));

        renderHook(() => useAppInitialization());

        await waitFor(() => {
            expect(notifyUser).toHaveBeenCalledWith('App failed to load — please reload the page.', 'error');
        });
        expect(reportProjectLoadFailure).toHaveBeenCalledWith({
            message: 'App failed to load — please reload the page.',
            projectName: 'Untitled Project',
        });
        expect(loadProject).not.toHaveBeenCalled();
    });

    it('surfaces corrupt or rootless persistence instead of completing first-run startup', async () => {
        vi.mocked(loadProject).mockRejectedValueOnce(new Error('persisted root disappeared'));

        renderHook(() => useAppInitialization());

        await waitFor(() => {
            expect(logger.error).toHaveBeenCalled();
        });
        expect(finishProjectLoading).not.toHaveBeenCalled();
        expect(loadProject).toHaveBeenCalledOnce();
    });

    it('passes recent projectId to reportProjectLoadFailure when boot fails before initialization', async () => {
        projectStoreMock.current = {
            name: 'Night Shift',
            loading: true,
            initialized: false,
        };
        vi.mocked(getRecentProjects).mockReturnValueOnce([
            {
                key: 'sourdaw:project:1700000000000',
                name: 'Night Shift',
                updatedAt: 1_700_000_000_000,
                projectId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            },
        ]);
        vi.mocked(loadProject).mockRejectedValueOnce(new Error('corrupt root'));

        renderHook(() => useAppInitialization());

        await waitFor(() => {
            expect(reportProjectLoadFailure).toHaveBeenCalledWith({
                message: 'App failed to load — please reload the page.',
                projectName: 'Night Shift',
                projectId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            });
        });
    });

    it('preserves an already-published post-switch failure instead of overwriting it', async () => {
        projectLoadFailureMock.current = {
            message: 'Post-switch failure',
            projectName: 'Damaged Directory Song',
            projectId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        };
        vi.mocked(loadProject).mockRejectedValueOnce(new Error('corrupt root'));

        renderHook(() => useAppInitialization());

        await waitFor(() => {
            expect(logger.error).toHaveBeenCalled();
        });
        expect(reportProjectLoadFailure).not.toHaveBeenCalled();
    });
});

describe('useAppInitialization — first-load shortcut hint', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers();
        projectStoreMock.current = null;
        mockPreferencesValueHolder.current = { uiScale: 1, autoSave: false, autoSaveIntervalMs: 30_000 };
        vi.mocked(resumeEngine).mockResolvedValue(undefined);
        vi.mocked(requestMicPermission).mockResolvedValue(false);
        try {
            localStorage.removeItem('wd:first-load-hint-shown');
        } catch {
            // ignore: localStorage may be unavailable
        }
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        try {
            localStorage.removeItem('wd:first-load-hint-shown');
        } catch {
            // ignore: localStorage may be unavailable
        }
    });

    it('shows neutral shortcut copy after the first-load delay and persists the shown flag', () => {
        renderHook(() => useAppInitialization());

        act(() => {
            vi.advanceTimersByTime(2999);
        });

        expect(notifyUser).not.toHaveBeenCalledWith('Press ? for shortcuts · Cmd/Ctrl+K to search commands', 'info');

        act(() => {
            vi.advanceTimersByTime(1);
        });

        expect(notifyUser).toHaveBeenCalledWith('Press ? for shortcuts · Cmd/Ctrl+K to search commands', 'info');
        expect(localStorage.getItem('wd:first-load-hint-shown')).toBe('1');
    });
    it('does not show the hint again after reload', () => {
        localStorage.setItem('wd:first-load-hint-shown', '1');
        renderHook(() => useAppInitialization());
        act(() => {
            vi.advanceTimersByTime(3000);
        });
        expect(notifyUser).not.toHaveBeenCalledWith('Press ? for shortcuts · Cmd/Ctrl+K to search commands', 'info');
    });

    it('treats a malformed flag as unseen and cancels on unmount', () => {
        localStorage.setItem('wd:first-load-hint-shown', 'true');
        const { unmount } = renderHook(() => useAppInitialization());
        unmount();
        act(() => {
            vi.advanceTimersByTime(3000);
        });
        expect(notifyUser).not.toHaveBeenCalledWith('Press ? for shortcuts · Cmd/Ctrl+K to search commands', 'info');
        expect(localStorage.getItem('wd:first-load-hint-shown')).toBe('true');
        renderHook(() => useAppInitialization());
        act(() => {
            vi.advanceTimersByTime(3000);
        });
        expect(notifyUser).toHaveBeenCalledWith('Press ? for shortcuts · Cmd/Ctrl+K to search commands', 'info');
    });

    it('suppresses the hint when storage reads fail', () => {
        vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
            throw new Error('denied');
        });
        renderHook(() => useAppInitialization());
        act(() => {
            vi.advanceTimersByTime(3000);
        });
        expect(notifyUser).not.toHaveBeenCalledWith('Press ? for shortcuts · Cmd/Ctrl+K to search commands', 'info');
    });

    it('retries on a later mount after a refused write', () => {
        const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new Error('denied');
        });
        const first = renderHook(() => useAppInitialization());
        act(() => {
            vi.advanceTimersByTime(3000);
        });
        first.unmount();
        write.mockRestore();
        renderHook(() => useAppInitialization());
        act(() => {
            vi.advanceTimersByTime(3000);
        });
        expect(
            vi
                .mocked(notifyUser)
                .mock.calls.filter(([message]) => message === 'Press ? for shortcuts · Cmd/Ctrl+K to search commands')
        ).toHaveLength(2);
        expect(localStorage.getItem('wd:first-load-hint-shown')).toBe('1');
    });
});

describe('useAppInitialization — library restore', () => {
    it('does not seed after a failed restore', async () => {
        vi.clearAllMocks();
        vi.mocked(restoreLibrary).mockResolvedValueOnce('failed');
        renderHook(() => useAppInitialization());
        await act(async () => {
            await Promise.resolve();
        });
        expect(seedFactoryLibrary).not.toHaveBeenCalled();
        expect(getAudioContext).not.toHaveBeenCalled();
    });

    it('seeds after a successful restore', async () => {
        vi.clearAllMocks();
        vi.mocked(restoreLibrary).mockResolvedValueOnce('restored');
        renderHook(() => useAppInitialization());
        await waitFor(() => expect(seedFactoryLibrary).toHaveBeenCalledOnce());
        expect(getAudioContext).toHaveBeenCalledOnce();
    });
});

describe('startup library persistence', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        localStorage.clear();
    });

    it('retains saved library rows when a startup read fails while writes remain available', async () => {
        vi.clearAllMocks();
        vi.stubGlobal('indexedDB', new IDBFactory());
        localStorage.clear();
        const { libraryStore } = await import('#/modules/SampleLibrary/stores');
        const { restoreLibrary: realRestore, seedFactoryLibrary: realSeed } = await vi.importActual<
            typeof import('#/modules/SampleLibrary/useCases')
        >('#/modules/SampleLibrary/useCases');
        const openDb = () =>
            new Promise<IDBDatabase>((resolve, reject) => {
                const request = indexedDB.open('sourdaw-library', 1);
                request.onupgradeneeded = () => {
                    for (const name of ['roots', 'handles', 'samples']) {
                        request.result.createObjectStore(name, { keyPath: 'id' });
                    }
                };
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            });
        const db = await openDb();
        await new Promise<void>((resolve, reject) => {
            const tx = db.transaction(['roots', 'handles', 'samples'], 'readwrite');
            tx.objectStore('roots').put({
                id: 'user-root',
                name: 'User',
                provider: 'browser',
                rootRef: 'user',
                connectedAt: 1,
                status: 'ready',
                fileCount: 1,
                settings: { recursive: true },
            });
            tx.objectStore('handles').put({ id: 'user-root', handle: { name: 'User' } });
            tx.objectStore('samples').put({
                id: 'user-sample',
                libraryRootId: 'user-root',
                relativePath: 'User.wav',
                displayName: 'User',
                ext: 'wav',
                folder: '',
                sync: { exists: true, status: 'indexed' },
                format: {},
                tags: [],
                favorite: false,
            });
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error);
        });
        db.close();
        localStorage.setItem('wd:library-active-root', 'user-root');
        const failure = vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementationOnce(() => {
            throw new Error('injected read failure');
        });
        let restoreDone: ReturnType<typeof restoreLibrary> = Promise.resolve('restored');
        let seedDone: Promise<void> | undefined;
        vi.mocked(restoreLibrary).mockImplementation(() => {
            restoreDone = realRestore();
            return restoreDone;
        });
        vi.mocked(seedFactoryLibrary).mockImplementation((ctx) => {
            seedDone = realSeed(ctx);
            return seedDone;
        });
        const view = renderHook(() => useAppInitialization());
        await act(async () => {
            await restoreDone;
            await Promise.resolve();
            if (seedDone) {
                await seedDone;
            }
        });
        expect(failure).toHaveBeenCalledOnce();
        const reopened = await openDb();
        const rows = await new Promise<{ roots: IDBValidKey[]; handles: IDBValidKey[]; samples: IDBValidKey[] }>(
            (resolve, reject) => {
                const tx = reopened.transaction(['roots', 'handles', 'samples'], 'readonly');
                const roots = tx.objectStore('roots').getAllKeys();
                const handles = tx.objectStore('handles').getAllKeys();
                const samples = tx.objectStore('samples').getAllKeys();
                tx.oncomplete = () =>
                    resolve({ roots: roots.result, handles: handles.result, samples: samples.result });
                tx.onabort = () => reject(tx.error);
            }
        );
        reopened.close();
        view.unmount();
        expect(rows).toEqual({ roots: ['user-root'], handles: ['user-root'], samples: ['user-sample'] });
        expect(localStorage.getItem('wd:library-active-root')).toBe('user-root');
        expect(notifyUser).toHaveBeenCalledWith(
            'Could not load your saved sample library. It may be unavailable this session.',
            'error'
        );
        seedDone = undefined;
        const secondView = renderHook(() => useAppInitialization());
        await act(async () => {
            await restoreDone;
            await Promise.resolve();
            if (seedDone) {
                await seedDone;
            }
        });
        expect(libraryStore.value?.roots.map((root) => root.id)).toEqual(['user-root', 'factory-root']);
        expect(libraryStore.value?.samples.map((sample) => sample.id)).toEqual(['user-sample', 'factory-sample']);
        expect(libraryStore.value?.activeRootId).toBe('user-root');
        expect(libraryStore.value?.folderTrees['user-root']).toBeDefined();
        expect(localStorage.getItem('test:factory-seeded')).not.toBeNull();
        secondView.unmount();
    });
});

describe('useAppInitialization — automatic project backups governed by preferences', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers();
        projectStoreMock.current = { projectId: 'project-1', loading: false, dirty: false };
        transportStateMock.current = { isPlaying: false, isRecording: false };
        vi.mocked(resumeEngine).mockResolvedValue(undefined);
        vi.mocked(requestMicPermission).mockResolvedValue(false);
        vi.mocked(createProjectBackup).mockResolvedValue({ status: 'skipped', reason: 'unchanged' });
        mockPreferencesValueHolder.current = {
            uiScale: 1,
            autoSave: false,
            autoBackupEnabled: true,
            autoBackupIntervalMs: 60_000,
            autoBackupMaxCount: 10,
        };
        if (typeof localStorage !== 'undefined') {
            localStorage.setItem('wd:first-load-hint-shown', '1');
        }
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        if (typeof localStorage !== 'undefined') {
            localStorage.removeItem('wd:first-load-hint-shown');
        }
    });

    it('fires createProjectBackup with configured maxCount on interval when enabled and project is open', async () => {
        mockPreferencesValueHolder.current = {
            uiScale: 1,
            autoSave: false,
            autoBackupEnabled: true,
            autoBackupIntervalMs: 60_000,
            autoBackupMaxCount: 20,
        };

        renderHook(() => useAppInitialization());

        await vi.advanceTimersByTimeAsync(59_999);
        expect(createProjectBackup).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(createProjectBackup).toHaveBeenCalledTimes(1);
        expect(createProjectBackup).toHaveBeenLastCalledWith({ maxCount: 20 });

        await vi.advanceTimersByTimeAsync(60_000);
        expect(createProjectBackup).toHaveBeenCalledTimes(2);
    });

    it('does not fire when autoBackupEnabled is false', async () => {
        mockPreferencesValueHolder.current = {
            uiScale: 1,
            autoSave: false,
            autoBackupEnabled: false,
            autoBackupIntervalMs: 60_000,
            autoBackupMaxCount: 10,
        };

        renderHook(() => useAppInitialization());

        await vi.advanceTimersByTimeAsync(180_000);
        expect(createProjectBackup).not.toHaveBeenCalled();
    });

    it('re-arms when autoBackupIntervalMs or autoBackupMaxCount changes', async () => {
        renderHook(() => useAppInitialization());

        await vi.advanceTimersByTimeAsync(60_000);
        expect(createProjectBackup).toHaveBeenCalledTimes(1);
        expect(createProjectBackup).toHaveBeenLastCalledWith({ maxCount: 10 });

        mockPreferencesValueHolder.current = {
            uiScale: 1,
            autoSave: false,
            autoBackupEnabled: true,
            autoBackupIntervalMs: 300_000,
            autoBackupMaxCount: 50,
        };
        act(() => {
            for (const listener of preferenceListeners) {
                listener();
            }
        });

        await vi.advanceTimersByTimeAsync(299_999);
        expect(createProjectBackup).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1);
        expect(createProjectBackup).toHaveBeenCalledTimes(2);
        expect(createProjectBackup).toHaveBeenLastCalledWith({ maxCount: 50 });
    });

    it('skips while recording is active, and fires while playing without recording', async () => {
        transportStateMock.current = { isPlaying: true, isRecording: true };
        renderHook(() => useAppInitialization());

        await vi.advanceTimersByTimeAsync(60_000);
        expect(createProjectBackup).not.toHaveBeenCalled();

        transportStateMock.current = { isPlaying: true, isRecording: false };
        await vi.advanceTimersByTimeAsync(60_000);
        expect(createProjectBackup).toHaveBeenCalledTimes(1);
        expect(createProjectBackup).toHaveBeenLastCalledWith({ maxCount: 10 });
    });

    it('prevents overlapping backup ticks while a previous backup is still in flight', async () => {
        let resolveFirst: (() => void) | undefined;
        vi.mocked(createProjectBackup).mockReturnValueOnce(
            new Promise((resolve) => {
                resolveFirst = () => resolve({ status: 'skipped', reason: 'unchanged' });
            })
        );

        renderHook(() => useAppInitialization());

        await vi.advanceTimersByTimeAsync(180_000);
        expect(createProjectBackup).toHaveBeenCalledTimes(1);

        await act(async () => {
            resolveFirst?.();
            await Promise.resolve();
        });

        await vi.advanceTimersByTimeAsync(60_000);
        expect(createProjectBackup).toHaveBeenCalledTimes(2);
    });

    it('stops firing and unsubscribes on unmount', async () => {
        const { unmount } = renderHook(() => useAppInitialization());
        expect(preferenceListeners.size).toBeGreaterThan(0);

        unmount();
        expect(preferenceListeners.size).toBe(0);
        act(() => {
            for (const listener of preferenceListeners) {
                listener();
            }
        });

        await vi.advanceTimersByTimeAsync(180_000);
        expect(createProjectBackup).not.toHaveBeenCalled();
    });

    it('skips when project is missing or loading, then fires once loading completes', async () => {
        projectStoreMock.current = null;
        renderHook(() => useAppInitialization());

        await vi.advanceTimersByTimeAsync(60_000);
        expect(createProjectBackup).not.toHaveBeenCalled();

        projectStoreMock.current = { projectId: 'project-1', loading: true, dirty: false };
        await vi.advanceTimersByTimeAsync(60_000);
        expect(createProjectBackup).not.toHaveBeenCalled();

        projectStoreMock.current = { projectId: 'project-1', loading: false, dirty: false };
        await vi.advanceTimersByTimeAsync(60_000);
        expect(createProjectBackup).toHaveBeenCalledTimes(1);
    });

    it('logs a warning and continues firing subsequent ticks if createProjectBackup rejects', async () => {
        vi.mocked(createProjectBackup)
            .mockRejectedValueOnce(new Error('transient backup rejection'))
            .mockResolvedValue({ status: 'skipped', reason: 'unchanged' });

        renderHook(() => useAppInitialization());

        await vi.advanceTimersByTimeAsync(60_000);
        expect(createProjectBackup).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(
            '[useAppInitialization] Automatic project backup tick failed:',
            expect.any(Error)
        );

        await vi.advanceTimersByTimeAsync(60_000);
        expect(createProjectBackup).toHaveBeenCalledTimes(2);
    });

    it('does not reset the active backup interval when unrelated preferences change', async () => {
        renderHook(() => useAppInitialization());

        await vi.advanceTimersByTimeAsync(30_000);
        expect(createProjectBackup).not.toHaveBeenCalled();

        mockPreferencesValueHolder.current = {
            ...mockPreferencesValueHolder.current,
            theme: 'light',
            autoBackupMaxCount: 20,
        };
        act(() => {
            for (const listener of preferenceListeners) {
                listener();
            }
        });

        await vi.advanceTimersByTimeAsync(30_000);
        expect(createProjectBackup).toHaveBeenCalledTimes(1);
        expect(createProjectBackup).toHaveBeenLastCalledWith({ maxCount: 20 });
    });
});
