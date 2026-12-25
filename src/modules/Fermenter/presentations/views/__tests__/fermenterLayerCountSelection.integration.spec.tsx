import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { resolveEligibleDeviceWriteTarget, trackStore } from '#/modules/Arrangement/stores';
import {
    clampDeviceParameterValue,
    createTrack,
    getArrangementHandlers,
    persistDevicePatch,
} from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, redo, undo } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import {
    setNotificationEventBus,
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
} from '#/utils/Notification/notificationEventBus';

import { DEFAULT_PATCH, type FermenterPatch } from '../../../models/FermenterPatch';
import { fromFermenterDeviceState, toFermenterDeviceState } from '../../../models/FermenterPatchState';
import { fermenterStore, getFermenterState } from '../../../stores/fermenterStore';
import { commitFermenterPatch } from '../../../useCases/commitFermenterPatch';
import { fermenterDependenciesHolder, setFermenterDependencies } from '../../../useCases/fermenterDependencies';
import { fermenterPatchBatcher } from '../../../useCases/fermenterParamBridge/fermenterParamBatcher';
import { getFermenterHandlers } from '../../../useCases/getFermenterHandlers';
import { FermenterPanel } from '../FermenterPanel';

const DEVICE = 'fermenter-layer-count';

function readProjectPatch(deviceId = DEVICE): FermenterPatch | undefined {
    const document = getCrdtDoc<{
        tracks: { tracks: Array<{ devices: Array<{ id: string; deviceState?: unknown }> }> };
    }>('root');
    const device = document?.tracks.tracks
        .flatMap((track) => track.devices)
        .find((candidate) => candidate.id === deviceId);
    return fromFermenterDeviceState(device?.deviceState) ?? undefined;
}

describe('Fermenter layer count selection', () => {
    beforeEach(async () => {
        fillActionDispatchRegisteredPorts();
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: async () => undefined });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Fermenter layer count selection');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getFermenterHandlers());
        clearUndoHistory();
        projectStore.set({ ...defaultProjectStoreState, loading: false });
        setNotificationEventBus(
            createEventBus<{
                'ui.notify': NotifyPayload;
                'ui.confirm': ConfirmPayload;
                'ui.prompt': PromptPayload;
            }>()
        );
        trackStore.set({
            tracks: [
                {
                    ...createTrack({ id: 'track', name: 'Track', kind: 'midi' }),
                    devices: [
                        {
                            id: DEVICE,
                            type: 'fermenter',
                            name: 'Fermenter',
                            bypassed: false,
                            parameterValues: {},
                            deviceState: toFermenterDeviceState(DEFAULT_PATCH),
                        },
                    ],
                },
            ],
            selectedTrackId: 'track',
            ghostClips: [],
        });
        fermenterStore.set({});
        setFermenterDependencies({
            clampDeviceParameterValue,
            persistDevicePatch,
            resolveEligibleDeviceWriteTarget,
            updateDeviceParam: vi.fn(),
            updateDevicePatch: vi.fn(),
            getAllTracks: () => trackStore.value?.tracks ?? [],
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
        fermenterPatchBatcher.cancel(DEVICE);
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
        configureAutomergeStoragePort(null);
        fermenterStore.set({});
        fermenterDependenciesHolder.current = null;
    });

    function seedProjectPatch(patch: FermenterPatch) {
        trackStore.set({
            tracks: [
                {
                    ...createTrack({ id: 'track', name: 'Track', kind: 'midi' }),
                    devices: [
                        {
                            id: DEVICE,
                            type: 'fermenter',
                            name: 'Fermenter',
                            bypassed: false,
                            parameterValues: {},
                            deviceState: toFermenterDeviceState(patch),
                        },
                    ],
                },
            ],
            selectedTrackId: 'track',
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
        fermenterStore.set({});
    }

    function renderPanel() {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        return render(
            <QueryClientProvider client={client}>
                <FermenterPanel deviceId={DEVICE} />
            </QueryClientProvider>
        );
    }

    /** A key of the row at the head of the Oscillator tab. */
    function layerKey(number: number) {
        return within(screen.getByRole('group', { name: 'Layer' })).getByRole('button', { name: `Layer ${number}` });
    }

    function openLayersTab() {
        fireEvent.click(screen.getByRole('tab', { name: 'Layers' }));
    }

    it('retargets selection to Layer 1 when decreasing from 2 layers with Layer 2 selected', async () => {
        renderPanel();
        openLayersTab();
        fireEvent.click(screen.getByRole('button', { name: 'Increase layer count' }));
        fireEvent.click(screen.getByRole('button', { name: /Layer 2/ }));

        await waitFor(() => {
            expect(screen.getByRole('button', { name: /Layer 2/ })).toHaveAttribute('aria-pressed', 'true');
            expect(screen.getByRole('slider', { name: 'Layer 2 level' })).toBeVisible();
        });

        fireEvent.click(screen.getByRole('button', { name: 'Decrease layer count' }));

        await waitFor(() => {
            expect(getFermenterState(DEVICE).patch.numLayers).toBe(1);
            expect(getFermenterState(DEVICE).patch.activeLayer).toBe(0);
            expect(readProjectPatch()?.numLayers).toBe(1);
            expect(readProjectPatch()?.activeLayer).toBe(0);
        });

        const layer1Button = screen.getByRole('button', { name: /Layer 1/ });
        expect(layer1Button).toHaveAttribute('aria-pressed', 'true');
        expect(layer1Button).toHaveTextContent('Layer 1Wavetable');
        expect(screen.getByRole('slider', { name: 'Layer 1 level' })).toBeVisible();
        expect(screen.getByRole('slider', { name: 'Layer 1 pan' })).toBeVisible();
        expect(screen.queryByRole('slider', { name: 'Layer 2 level' })).toBeNull();
        expect(screen.queryByRole('slider', { name: 'Layer 2 pan' })).toBeNull();

        fireEvent.click(screen.getByRole('tab', { name: 'Oscillator' }));
        expect(layerKey(1)).toBeVisible();
        expect(layerKey(1)).toHaveAttribute('aria-pressed', 'true');
        expect(layerKey(1)).not.toHaveAttribute('aria-disabled');
        expect(layerKey(2)).toHaveAttribute('aria-pressed', 'false');
    });

    it('preserves the retargeted Layer 1 selection when reopening the panel after commit', async () => {
        const view = renderPanel();
        openLayersTab();
        fireEvent.click(screen.getByRole('button', { name: 'Increase layer count' }));
        fireEvent.click(screen.getByRole('button', { name: /Layer 2/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Decrease layer count' }));

        await waitFor(() => {
            expect(readProjectPatch()?.numLayers).toBe(1);
            expect(readProjectPatch()?.activeLayer).toBe(0);
        });

        view.unmount();
        fermenterStore.set({});

        renderPanel();
        openLayersTab();
        expect(screen.getByRole('button', { name: /Layer 1/ })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('slider', { name: 'Layer 1 level' })).toBeVisible();
        expect(screen.getByRole('slider', { name: 'Layer 1 pan' })).toBeVisible();
    });

    it('keeps Layer 2 selected when decreasing from 3 layers to 2', async () => {
        seedProjectPatch({ ...DEFAULT_PATCH, numLayers: 3, activeLayer: 1 });
        renderPanel();
        openLayersTab();

        fireEvent.click(screen.getByRole('button', { name: 'Decrease layer count' }));

        await waitFor(() => {
            expect(getFermenterState(DEVICE).patch.numLayers).toBe(2);
            expect(getFermenterState(DEVICE).patch.activeLayer).toBe(1);
            expect(readProjectPatch()?.numLayers).toBe(2);
            expect(readProjectPatch()?.activeLayer).toBe(1);
        });

        expect(screen.getByRole('button', { name: /Layer 2/ })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('slider', { name: 'Layer 2 level' })).toBeVisible();
        expect(screen.getByRole('slider', { name: 'Layer 2 pan' })).toBeVisible();
    });

    it('keeps the remaining final layer selected while stepping down from 4 to 1', async () => {
        seedProjectPatch({ ...DEFAULT_PATCH, numLayers: 4, activeLayer: 3 });
        renderPanel();
        openLayersTab();

        for (const expectedCount of [3, 2, 1]) {
            fireEvent.click(screen.getByRole('button', { name: 'Decrease layer count' }));

            await waitFor(() => {
                expect(getFermenterState(DEVICE).patch.numLayers).toBe(expectedCount);
                expect(getFermenterState(DEVICE).patch.activeLayer).toBe(expectedCount - 1);
            });

            expect(screen.getByRole('button', { name: new RegExp(`Layer ${expectedCount}`) })).toHaveAttribute(
                'aria-pressed',
                'true'
            );
            expect(screen.getByRole('slider', { name: `Layer ${expectedCount} level` })).toBeVisible();
        }
    });

    it('renders pre-existing inactive activeLayer state without mutating project truth on open', () => {
        seedProjectPatch({ ...DEFAULT_PATCH, numLayers: 1, activeLayer: 1 });
        renderPanel();

        fireEvent.click(screen.getByRole('tab', { name: 'Oscillator' }));
        expect(layerKey(2)).toBeVisible();
        expect(layerKey(2)).toHaveAttribute('aria-pressed', 'true');
        expect(layerKey(2)).toHaveAttribute('aria-disabled', 'true');
        expect(readProjectPatch()?.numLayers).toBe(1);
        expect(readProjectPatch()?.activeLayer).toBe(1);
    });

    it('undoes and redoes an atomic commitFermenterPatch layer count and activeLayer change', async () => {
        seedProjectPatch({ ...DEFAULT_PATCH, numLayers: 2, activeLayer: 1 });
        renderPanel();
        openLayersTab();

        const committed = await commitFermenterPatch({
            deviceId: DEVICE,
            patch: { ...DEFAULT_PATCH, numLayers: 1, activeLayer: 0 },
            label: 'Change Fermenter layer count',
        });
        expect(committed).toBe(true);

        await waitFor(() => {
            expect(screen.getByRole('button', { name: /Layer 1/ })).toHaveAttribute('aria-pressed', 'true');
            expect(readProjectPatch()?.numLayers).toBe(1);
            expect(readProjectPatch()?.activeLayer).toBe(0);
        });

        await undo();
        await waitFor(() => {
            expect(readProjectPatch()?.numLayers).toBe(2);
            expect(readProjectPatch()?.activeLayer).toBe(1);
            expect(screen.getByRole('button', { name: /Layer 2/ })).toHaveAttribute('aria-pressed', 'true');
        });

        await redo();
        await waitFor(() => {
            expect(readProjectPatch()?.numLayers).toBe(1);
            expect(readProjectPatch()?.activeLayer).toBe(0);
            expect(screen.getByRole('button', { name: /Layer 1/ })).toHaveAttribute('aria-pressed', 'true');
        });
    });
});
