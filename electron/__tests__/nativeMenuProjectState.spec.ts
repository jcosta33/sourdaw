import { describe, expect, it, vi } from 'vitest';

import { createNativeMenuProjectStateController } from '../nativeMenuProjectState.js';

describe('native menu project-state controller', () => {
    it('applies the latest title, dirty indicator, and recent-project projection', () => {
        const window = {
            isDestroyed: () => false,
            setTitle: vi.fn(),
            setDocumentEdited: vi.fn(),
        };
        const updateCloseState = vi.fn();
        const rebuildApplicationMenu = vi.fn();
        const controller = createNativeMenuProjectStateController({
            updateCloseState,
            getWindow: () => window,
            rebuildApplicationMenu,
        });

        controller.apply({
            title: 'First mix',
            dirty: false,
            durabilityPending: false,
            projectKey: 'first',
            revision: 'revision-1',
            recentProjects: [],
        });
        controller.apply({
            title: 'Final mix',
            dirty: true,
            durabilityPending: false,
            projectKey: 'final',
            revision: 'revision-2',
            recentProjects: [{ key: 'sourdaw:project:10', name: 'Final mix' }],
        });

        expect(window.setTitle).toHaveBeenLastCalledWith('Final mix — Sourdaw');
        expect(window.setDocumentEdited).toHaveBeenLastCalledWith(true);
        expect(updateCloseState).toHaveBeenLastCalledWith({
            title: 'Final mix',
            dirty: true,
            durabilityPending: false,
            projectKey: 'final',
            revision: 'revision-2',
            recentProjects: [{ key: 'sourdaw:project:10', name: 'Final mix' }],
        });
        expect(rebuildApplicationMenu).toHaveBeenLastCalledWith([{ key: 'sourdaw:project:10', name: 'Final mix' }]);
        expect(rebuildApplicationMenu).toHaveBeenCalledTimes(2);
    });

    it('rebuilds only when a recent project key or name changes', () => {
        const rebuildApplicationMenu = vi.fn();
        const controller = createNativeMenuProjectStateController({
            updateCloseState: vi.fn(),
            getWindow: () => undefined,
            rebuildApplicationMenu,
        });
        const state = {
            title: 'Song',
            dirty: false,
            durabilityPending: false,
            projectKey: 'song',
            revision: '1',
            recentProjects: [{ key: 'one', name: 'One' }],
        };
        controller.apply(state);
        controller.apply({ ...state, title: 'Renamed window' });
        controller.apply({ ...state, recentProjects: [{ key: 'one', name: 'Renamed recent' }] });
        controller.apply({ ...state, recentProjects: [{ key: 'two', name: 'Renamed recent' }] });
        expect(rebuildApplicationMenu).toHaveBeenCalledTimes(3);
    });

    it('rebuilds when recent projects keep their entries but change order', () => {
        const rebuildApplicationMenu = vi.fn();
        const controller = createNativeMenuProjectStateController({
            updateCloseState: vi.fn(),
            getWindow: () => undefined,
            rebuildApplicationMenu,
        });
        const state = {
            title: 'Song',
            dirty: false,
            durabilityPending: false,
            projectKey: 'song',
            revision: '1',
        };

        controller.apply({
            ...state,
            recentProjects: [
                { key: 'a', name: 'A' },
                { key: 'b', name: 'B' },
            ],
        });
        controller.apply({
            ...state,
            recentProjects: [
                { key: 'b', name: 'B' },
                { key: 'a', name: 'A' },
            ],
        });

        expect(rebuildApplicationMenu).toHaveBeenNthCalledWith(1, [
            { key: 'a', name: 'A' },
            { key: 'b', name: 'B' },
        ]);
        expect(rebuildApplicationMenu).toHaveBeenNthCalledWith(2, [
            { key: 'b', name: 'B' },
            { key: 'a', name: 'A' },
        ]);
    });

    it('keeps a clean replacement visibly edited while its identity snapshot is pending', () => {
        const window = {
            isDestroyed: () => false,
            setTitle: vi.fn(),
            setDocumentEdited: vi.fn(),
        };
        const controller = createNativeMenuProjectStateController({
            updateCloseState: vi.fn(),
            getWindow: () => window,
            rebuildApplicationMenu: vi.fn(),
        });

        controller.apply({
            title: 'Untitled Project',
            dirty: false,
            durabilityPending: true,
            projectKey: 'untitled',
            revision: 'revision-1',
            recentProjects: [],
        });

        expect(window.setDocumentEdited).toHaveBeenCalledWith(true);
    });

    it('marks the window document edited while a recording is active even if the project is otherwise clean', () => {
        const window = {
            isDestroyed: () => false,
            setTitle: vi.fn(),
            setDocumentEdited: vi.fn(),
        };
        const controller = createNativeMenuProjectStateController({
            updateCloseState: vi.fn(),
            getWindow: () => window,
            rebuildApplicationMenu: vi.fn(),
        });

        controller.apply({
            title: 'Live take',
            dirty: false,
            durabilityPending: false,
            recording: true,
            projectKey: 'live-take',
            revision: 'revision-1',
            recentProjects: [],
        });

        expect(window.setDocumentEdited).toHaveBeenCalledWith(true);
    });
});
