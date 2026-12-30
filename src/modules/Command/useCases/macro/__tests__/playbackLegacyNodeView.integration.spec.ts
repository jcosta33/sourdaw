import { afterEach, describe, expect, it, vi } from 'vitest';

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
            },
        ];

        sidechainStore.set({ routes });
        transportStore.set(defaultTransportState);

        try {
            expect(macroStore.value?.macros[0]?.id).toBe('legacy-view');
            await playMacro('legacy-view');
            expect(transportStore.value?.countInEnabled).toBe(true);
            expect(transportStore.value?.preRollEnabled).toBe(true);
            expect(sidechainStore.value?.routes).toEqual(routes);

            await undo();
            expect(transportStore.value?.countInEnabled).toBe(false);
            expect(transportStore.value?.preRollEnabled).toBe(false);
            expect(sidechainStore.value?.routes).toEqual(routes);

            await redo();
            expect(transportStore.value?.countInEnabled).toBe(true);
            expect(transportStore.value?.preRollEnabled).toBe(true);
            expect(sidechainStore.value?.routes).toEqual(routes);
        } finally {
            clearUndoHistory();
            clearHandlerRegistry();
            sidechainStore.set({ routes: [] });
            transportStore.set(defaultTransportState);
            configureAutomergeStoragePort(null);
        }
    });
});
