import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { setPluginSafeStartPolicy } from '#/modules/PluginHost/useCases';
import { getRecentProjects, loadProject } from '#/modules/Project/useCases';

import { safeStartPromptStore } from '../../../stores/safeStartStore';
import { useAppInitialization } from '../useAppInitialization';

const mocks = vi.hoisted(() => ({
    getLaunchState: vi.fn(),
    dismiss: vi.fn().mockResolvedValue(undefined),
    beginProjectOpen: vi.fn().mockResolvedValue(undefined),
    endProjectOpen: vi.fn().mockResolvedValue(undefined),
    beginPluginLoad: vi.fn().mockResolvedValue(undefined),
    endPluginLoad: vi.fn().mockResolvedValue(undefined),
    setPluginSafeStartPolicy: vi.fn(),
}));

vi.mock('../../../repositories/safeStartDesktop', () => ({
    safeStartDesktop: () => mocks,
}));

vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/PluginHost/useCases')>()),
    setPluginSafeStartPolicy: mocks.setPluginSafeStartPolicy,
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('#/modules/AudioEngine/useCases', () => ({
    initializeAudioEngine: vi.fn().mockResolvedValue(undefined),
    getAudioContext: vi.fn(() => ({})),
    setMasterGainValue: vi.fn(),
    resumeEngine: vi.fn(),
    syncNativeTimelineSamples: vi.fn(() => vi.fn()),
    syncAutoInputMonitoring: vi.fn(() => vi.fn()),
}));
vi.mock('#/modules/ControlRoom/useCases', () => ({
    syncControlRoomMonitoring: vi.fn(() => vi.fn()),
}));
vi.mock('#/modules/MIDI/useCases', () => ({
    initWebMidi: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('#/modules/Knead/useCases', () => ({
    syncKneadToEngine: vi.fn(() => vi.fn()),
}));
vi.mock('#/modules/Arrangement/useCases', () => ({
    syncSoloModePreference: vi.fn(() => vi.fn()),
}));
vi.mock('#/modules/Preferences/stores', () => ({
    preferencesStore: {
        value: { uiScale: 1, autoSave: false, autoBackupEnabled: false },
        subscribe: vi.fn(() => vi.fn()),
    },
}));
vi.mock('#/modules/Project/stores', () => ({
    projectStore: { value: null, set: vi.fn() },
    projectLoadFailureStore: { value: null, set: vi.fn() },
}));
vi.mock('#/modules/Project/useCases', () => ({
    createProjectBackup: vi.fn().mockResolvedValue({ status: 'skipped', reason: 'unchanged' }),
    finishProjectLoading: vi.fn(),
    getNewerProjectVersionMessage: vi.fn(() => 'newer'),
    getRecentProjects: vi.fn(() => []),
    isNewerProjectVersionError: vi.fn(() => false),
    loadProject: vi.fn().mockResolvedValue(true),
    reportProjectLoadFailure: vi.fn(),
    saveProject: vi.fn(),
    whenProjectIdentityTransitionDependenciesConfigured: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('#/modules/SampleLibrary/useCases', () => ({
    restoreLibrary: vi.fn().mockResolvedValue('skipped'),
    seedFactoryLibrary: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('#/modules/Synth/useCases', () => ({
    registerProSynthInstruments: vi.fn(),
}));
vi.mock('#/modules/Transport/useCases', () => ({
    ensureTrackStrips: vi.fn(() => ({ status: 'ready', externalPluginActivations: [] })),
    getTransportState: vi.fn(() => null),
    rearmNativeSessionAfterEngineRetire: vi.fn(() => vi.fn()),
    syncTransportMapsToNativeSession: vi.fn(() => vi.fn()),
}));
vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));
vi.mock('../../../useCases/hasShownFirstLoadHint', () => ({
    hasShownFirstLoadHint: () => true,
}));
vi.mock('../../../useCases/initProjectWorkingViewPersistence', () => ({
    initProjectWorkingViewPersistence: vi.fn(() => vi.fn()),
}));

describe('useAppInitialization — safe-start gate and project-open markers', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        safeStartPromptStore.set(null);
        vi.mocked(getRecentProjects).mockReturnValue([]);
        vi.mocked(loadProject).mockResolvedValue(true);
        mocks.beginProjectOpen.mockResolvedValue(undefined);
        mocks.endProjectOpen.mockResolvedValue(undefined);
    });

    it('halts boot project loading and populates safeStartPromptStore when a crash marker exists', async () => {
        mocks.getLaunchState.mockResolvedValueOnce({
            crashMarker: {
                version: 1,
                startedAtMs: 1234,
                projectOpen: true,
                projectId: 'proj-1',
                projectName: 'Damaged Session',
                loadingPlugins: [{ instanceId: 'inst-1', pluginId: 'vst3:bad', pluginName: 'BadPlugin' }],
            },
            requestedByLaunch: false,
        });

        renderHook(() => useAppInitialization());

        await waitFor(() => {
            expect(safeStartPromptStore.value).toEqual({
                reason: 'crash',
                projectOpen: true,
                projectId: 'proj-1',
                projectName: 'Damaged Session',
                loadingPlugins: [{ instanceId: 'inst-1', pluginId: 'vst3:bad', pluginName: 'BadPlugin' }],
            });
        });

        expect(loadProject).not.toHaveBeenCalled();
        expect(mocks.beginProjectOpen).not.toHaveBeenCalled();
    });

    it('halts boot project loading with user-requested reason when requestedByLaunch is true', async () => {
        mocks.getLaunchState.mockResolvedValueOnce({
            crashMarker: null,
            requestedByLaunch: true,
        });

        renderHook(() => useAppInitialization());

        await waitFor(() => {
            expect(safeStartPromptStore.value).toEqual({
                reason: 'user-requested',
                loadingPlugins: [],
            });
        });

        expect(loadProject).not.toHaveBeenCalled();
    });

    it('brackets normal boot loadProject with beginProjectOpen and endProjectOpen in order', async () => {
        mocks.getLaunchState.mockResolvedValueOnce({
            crashMarker: null,
            requestedByLaunch: false,
        });
        vi.mocked(getRecentProjects).mockReturnValueOnce([
            { key: 'sourdaw:project:1', name: 'Studio Mix', updatedAt: 1000, projectId: 'proj-studio' },
        ]);

        renderHook(() => useAppInitialization());

        await waitFor(() => {
            expect(mocks.endProjectOpen).toHaveBeenCalledTimes(1);
        });

        expect(safeStartPromptStore.value).toBeNull();
        expect(setPluginSafeStartPolicy).toHaveBeenCalledWith({ mode: 'normal' });
        expect(mocks.beginProjectOpen).toHaveBeenCalledWith({
            projectId: 'proj-studio',
            projectName: 'Studio Mix',
        });
        expect(loadProject).toHaveBeenCalledTimes(1);
        expect(mocks.beginProjectOpen.mock.invocationCallOrder[0]).toBeLessThan(
            vi.mocked(loadProject).mock.invocationCallOrder[0]!
        );
        expect(vi.mocked(loadProject).mock.invocationCallOrder[0]).toBeLessThan(
            mocks.endProjectOpen.mock.invocationCallOrder[0]!
        );
    });
});
