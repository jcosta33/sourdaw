import { describe, it, expect, vi, beforeEach } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import { stopPlayback } from '#/modules/Transport/useCases';

import { RECENT_PROJECTS_KEY } from '../../models/ProjectData';
import { readNamedProjectJson } from '../../repositories/project/readNamedProjectJson';
import { setProjectIdentityTransitionDependencies } from '../projectPersistence/projectIdentityTransitionDependencies';
import { addToRecentProjects } from '../recentProjects/addToRecentProjects';
import { getRecentProjects, recentProjectChanges } from '../recentProjects/helpers';
import { loadRecentProject } from '../recentProjects/loadRecentProject';
import { removeFromRecentProjects } from '../recentProjects/removeFromRecentProjects';

type RecentEntry = { name: string; key: string; updatedAt: number };

const storageMocks = vi.hoisted(() => {
    /** null so getRecentProjects() treats storage as empty through the sanitizer. */
    const mockGet = vi.fn(() => null as RecentEntry[] | null);
    const mockSet = vi.fn<(entries: RecentEntry[]) => void>();
    return { mockGet, mockSet };
});

const loadMocks = vi.hoisted(() => ({
    replaceProjectData: vi.fn(),
    runProjectLoadTransaction: vi.fn(),
}));

// replaceProjectData and runProjectLoadTransaction are mocked so loadRecentProject's
// not-found test does not walk the full project-replacement graph (AudioEngine, etc.).
vi.mock('../projectPersistence/helpers/replaceProjectData', () => ({
    replaceProjectData: loadMocks.replaceProjectData,
}));

vi.mock('../projectPersistence/helpers/runProjectLoadTransaction', () => ({
    runProjectLoadTransaction: loadMocks.runProjectLoadTransaction,
}));

vi.mock('#/modules/Project/repositories/project/readNamedProjectJson', () => ({
    readNamedProjectJson: vi.fn(),
}));

vi.mock('#/modules/Project/repositories/project/writeProjectJson', () => ({
    writeProjectJson: vi.fn(),
}));

vi.mock('#/infra/store/storage/createLocalStorage', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/infra/store/storage/createLocalStorage')>();

    return {
        ...actual,
        createLocalStorage: vi.fn((...args: Parameters<typeof actual.createLocalStorage>) => {
            const [key] = args;
            const adapter = actual.createLocalStorage(...args);
            if (key !== RECENT_PROJECTS_KEY) {
                return adapter;
            }

            return {
                ...adapter,
                get: storageMocks.mockGet,
                set: storageMocks.mockSet,
            };
        }),
    };
});

vi.mock('#/infra/logger/appLogger', () => ({
    logger: {
        warn: vi.fn(),
        error: vi.fn(),
        info: vi.fn(),
    },
}));

vi.mock('#/modules/Transport/useCases', () => ({
    preferencesSeededTransportState: vi.fn(() => {
        throw new Error('Unexpected preferencesSeededTransportState in this fixture');
    }),
    stopPlayback: vi.fn(),
    defaultTransportState: { masterGain: 75, isPlaying: false },
    ensureTrackStrips: vi.fn(),
    restoreTimelineMapSnapshot: vi.fn(),
    countSettledTakes: () => 0,
    isTransportIdle: () => true,
}));

describe('recentProjects injectables', () => {
    beforeEach(() => {
        storageMocks.mockGet.mockReturnValue(null);
        storageMocks.mockSet.mockClear();
        vi.mocked(readNamedProjectJson).mockReset();
        vi.clearAllMocks();
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: async () => undefined });
    });

    it('should prepend entry on addToRecentProjects', () => {
        addToRecentProjects('My Song', 'key-a');

        expect(storageMocks.mockSet).toHaveBeenCalledTimes(1);
        const first_call = storageMocks.mockSet.mock.calls[0];
        if (!first_call) {
            throw new Error('Expected recent-projects storage write');
        }
        const [entries] = first_call;
        expect(entries).toHaveLength(1);
        const entry = entries[0];
        if (!entry) {
            throw new Error('Expected written recent-project entry');
        }
        expect(entry.name).toBe('My Song');
        expect(entry.key).toBe('key-a');
        expect(entry).not.toHaveProperty('projectId');
        expect(Number.isFinite(entry.updatedAt)).toBe(true);
    });

    it('should store projectId on addToRecentProjects when provided', () => {
        addToRecentProjects('My Song', 'key-a', '11111111-1111-4111-8111-111111111111');

        expect(storageMocks.mockSet).toHaveBeenCalledTimes(1);
        const [entries] = storageMocks.mockSet.mock.calls[0] ?? [];
        expect(entries).toEqual([
            expect.objectContaining({
                name: 'My Song',
                key: 'key-a',
                projectId: '11111111-1111-4111-8111-111111111111',
            }),
        ]);
    });

    it('should filter key on removeFromRecentProjects', () => {
        storageMocks.mockGet.mockReturnValue([
            { name: 'A', key: 'k1', updatedAt: 1 },
            { name: 'B', key: 'k2', updatedAt: 2 },
        ]);

        removeFromRecentProjects('k1');

        expect(storageMocks.mockSet).toHaveBeenCalledWith([{ name: 'B', key: 'k2', updatedAt: 2 }]);
    });

    it('notifies Project-owned recent-list subscribers after a storage write', () => {
        const listener = vi.fn();
        const unsubscribe = recentProjectChanges.subscribe(listener);

        addToRecentProjects('My Song', 'key-a');
        unsubscribe();
        removeFromRecentProjects('key-a');

        expect(listener).toHaveBeenCalledTimes(1);
    });

    it('should expose getRecentProjects from storage', () => {
        storageMocks.mockGet.mockReturnValue([{ name: 'X', key: 'kx', updatedAt: 3 }]);
        expect(getRecentProjects()).toEqual([{ name: 'X', key: 'kx', updatedAt: 3 }]);
    });

    it('should return false and warn when loadRecentProject finds no stored JSON', async () => {
        vi.mocked(readNamedProjectJson).mockResolvedValue(null);

        const ok = await loadRecentProject('missing-key');

        expect(ok).toBe('not-found');
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('No project data found'));
        expect(stopPlayback).not.toHaveBeenCalled();
        expect(loadMocks.replaceProjectData).not.toHaveBeenCalled();
    });
});
