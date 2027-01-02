import { afterEach, describe, expect, it, vi } from 'vitest';

import { type Macro } from '../../../models/Macro';

const STORAGE_KEY = 'sourdaw:macros';

describe('stored node view macros', () => {
    afterEach(() => {
        localStorage.removeItem(STORAGE_KEY);
    });

    it('plays the surrounding actions without changing routing or adding an undo step', async () => {
        localStorage.setItem(
            STORAGE_KEY,
            JSON.stringify([
                {
                    id: 'legacy-view',
                    name: 'Legacy view',
                    createdAt: 0,
                    actions: [{ type: 'toggleCountIn' }, { type: 'toggleNodeView' }, { type: 'togglePreRoll' }],
                },
            ])
        );
        vi.resetModules();

        const { fillActionDispatchRegisteredPorts } = await import('#/app/__tests__/fillActionDispatchRegisteredPorts');
        const { configureAutomergeStoragePort } = await import('#/infra/store/storage/createAutomergeStorage');
        const { sidechainStore } = await import('#/modules/Routing/stores');
        const { getRoutingHandlers } = await import('#/modules/Routing/useCases');
        const { transportStore } = await import('#/modules/Transport/stores');
        const { defaultTransportState, getTransportHandlers } = await import('#/modules/Transport/useCases');
        const { clearHandlerRegistry, registerHandlerMap } = await import('../../../stores/handlerRegistry');
        const { macroStore } = await import('../../../stores/macroStore');
        const { undoStore } = await import('../../../stores/undoStore');
        const { clearUndoHistory } = await import('../../clearUndoHistory');
        const { undo } = await import('../../undo');
        const { redo } = await import('../../redo');
        const { playMacro } = await import('../playback');

        fillActionDispatchRegisteredPorts();
        configureAutomergeStoragePort(null);
        clearHandlerRegistry();
        registerHandlerMap(getTransportHandlers());
        registerHandlerMap(getRoutingHandlers());
        clearUndoHistory();

        const routes = [
            {
                id: 'route',
                sourceTrackId: 'source',
                targetTrackId: 'target',
                targetDeviceId: 'compressor',
                targetParameterId: 'threshold',
                gain: 0.5,
                tap: 'pre-fader' as const,
            },
        ];

        sidechainStore.set({ routes });
        transportStore.set(defaultTransportState);

        const historyTypes = (entries: NonNullable<typeof undoStore.value>['past']) =>
            entries.map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind));

        try {
            expect(macroStore.value?.macros[0]?.id).toBe('legacy-view');
            await playMacro('legacy-view');
            expect(transportStore.value?.countInEnabled).toBe(true);
            expect(transportStore.value?.preRollEnabled).toBe(true);
            expect(sidechainStore.value?.routes).toEqual(routes);
            expect(historyTypes(undoStore.value?.past ?? [])).toEqual(['toggleCountIn', 'togglePreRoll']);

            await undo();
            expect(transportStore.value?.countInEnabled).toBe(false);
            expect(transportStore.value?.preRollEnabled).toBe(false);
            expect(sidechainStore.value?.routes).toEqual(routes);
            expect(undoStore.value?.past).toEqual([]);
            expect(historyTypes(undoStore.value?.future ?? [])).toHaveLength(2);
            expect(historyTypes(undoStore.value?.future ?? [])).toEqual(
                expect.arrayContaining(['toggleCountIn', 'togglePreRoll'])
            );

            await redo();
            expect(transportStore.value?.countInEnabled).toBe(true);
            expect(transportStore.value?.preRollEnabled).toBe(true);
            expect(sidechainStore.value?.routes).toEqual(routes);
            expect(historyTypes(undoStore.value?.past ?? [])).toEqual(['toggleCountIn', 'togglePreRoll']);
            expect(undoStore.value?.future).toEqual([]);
        } finally {
            clearUndoHistory();
            clearHandlerRegistry();
            sidechainStore.set({ routes: [] });
            transportStore.set(defaultTransportState);
            configureAutomergeStoragePort(null);
        }
    });

    it('plays a stored macro containing only toggleNodeView as a clean no-op without adding an undo step', async () => {
        localStorage.setItem(
            STORAGE_KEY,
            JSON.stringify([
                {
                    id: 'legacy-view-only',
                    name: 'Legacy view only',
                    createdAt: 0,
                    actions: [{ type: 'toggleNodeView' }],
                },
            ])
        );
        vi.resetModules();

        const { fillActionDispatchRegisteredPorts } = await import('#/app/__tests__/fillActionDispatchRegisteredPorts');
        const { configureAutomergeStoragePort } = await import('#/infra/store/storage/createAutomergeStorage');
        const { getRoutingHandlers } = await import('#/modules/Routing/useCases');
        const { getTransportHandlers } = await import('#/modules/Transport/useCases');
        const { clearHandlerRegistry, registerHandlerMap } = await import('../../../stores/handlerRegistry');
        const { macroStore } = await import('../../../stores/macroStore');
        const { undoStore } = await import('../../../stores/undoStore');
        const { clearUndoHistory } = await import('../../clearUndoHistory');
        const { playMacro } = await import('../playback');

        fillActionDispatchRegisteredPorts();
        configureAutomergeStoragePort(null);
        clearHandlerRegistry();
        registerHandlerMap(getTransportHandlers());
        registerHandlerMap(getRoutingHandlers());
        clearUndoHistory();

        try {
            expect(macroStore.value?.macros[0]?.actions).toEqual([]);
            await expect(playMacro('legacy-view-only')).resolves.toBeUndefined();
            expect(undoStore.value?.past).toEqual([]);
            expect(undoStore.value?.future).toEqual([]);
        } finally {
            clearUndoHistory();
            clearHandlerRegistry();
            configureAutomergeStoragePort(null);
        }
    });

    it('skips toggleNodeView when playing an in-memory macro set directly via macroStore', async () => {
        vi.resetModules();

        const { fillActionDispatchRegisteredPorts } = await import('#/app/__tests__/fillActionDispatchRegisteredPorts');
        const { configureAutomergeStoragePort } = await import('#/infra/store/storage/createAutomergeStorage');
        const { getRoutingHandlers } = await import('#/modules/Routing/useCases');
        const { transportStore } = await import('#/modules/Transport/stores');
        const { defaultTransportState, getTransportHandlers } = await import('#/modules/Transport/useCases');
        const { clearHandlerRegistry, registerHandlerMap } = await import('../../../stores/handlerRegistry');
        const { macroStore } = await import('../../../stores/macroStore');
        const { undoStore } = await import('../../../stores/undoStore');
        const { clearUndoHistory } = await import('../../clearUndoHistory');
        const { playMacro } = await import('../playback');

        fillActionDispatchRegisteredPorts();
        configureAutomergeStoragePort(null);
        clearHandlerRegistry();
        registerHandlerMap(getTransportHandlers());
        registerHandlerMap(getRoutingHandlers());
        clearUndoHistory();
        transportStore.set(defaultTransportState);

        const actions: Macro['actions'] = JSON.parse(
            '[{"type":"toggleCountIn"},{"type":"toggleNodeView"},{"type":"togglePreRoll"}]'
        );

        macroStore.set({
            macros: [{ id: 'in-memory-legacy-view', name: 'In-memory legacy view', createdAt: 0, actions }],
            recording: false,
            currentRecording: [],
        });

        try {
            await playMacro('in-memory-legacy-view');
            expect(transportStore.value?.countInEnabled).toBe(true);
            expect(transportStore.value?.preRollEnabled).toBe(true);
            expect(
                (undoStore.value?.past ?? []).map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind))
            ).toEqual(['toggleCountIn', 'togglePreRoll']);
        } finally {
            macroStore.set({ macros: [], recording: false, currentRecording: [] });
            clearUndoHistory();
            clearHandlerRegistry();
            transportStore.set(defaultTransportState);
            configureAutomergeStoragePort(null);
        }
    });
});
