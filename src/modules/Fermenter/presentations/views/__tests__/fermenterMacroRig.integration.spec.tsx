import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { type ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { DevicePanelHeaderProvider } from '#/components/daw/DevicePanelHeader';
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
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import { clearUndoHistory } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';

import { DEFAULT_PATCH } from '../../../models/FermenterPatch';
import { fromFermenterDeviceState } from '../../../models/FermenterPatchState';
import { fermenterStore, getFermenterState } from '../../../stores/fermenterStore';
import { fermenterDependenciesHolder, setFermenterDependencies } from '../../../useCases/fermenterDependencies';
import { fermenterPatchBatcher } from '../../../useCases/fermenterParamBridge/fermenterParamBatcher';
import { getFermenterHandlers } from '../../../useCases/getFermenterHandlers';
import { FermenterPanel } from '../FermenterPanel';

const DEVICE = 'fermenter-macro-rig';

describe('Fermenter macro rig writes', () => {
    let originalScrollIntoView: PropertyDescriptor | undefined;

    beforeEach(async () => {
        originalScrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
            configurable: true,
            writable: true,
            value: vi.fn(),
        });
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: async () => undefined });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Fermenter macro rig');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getFermenterHandlers());
        clearUndoHistory();
        projectStore.set({ ...defaultProjectStoreState, loading: false });
        trackStore.set({
            tracks: [
                {
                    ...createTrack({ id: 'track', name: 'Track', kind: 'midi' }),
                    devices: [
                        { id: DEVICE, type: 'fermenter', name: 'Fermenter', bypassed: false, parameterValues: {} },
                        { id: 'other', type: 'fermenter', name: 'Other', bypassed: false, parameterValues: {} },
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
            getAllTracks: () => trackStore.value?.tracks ?? [],
        });
        flushAutomergeStorageWrites();
    });
    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
        if (originalScrollIntoView) {
            Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScrollIntoView);
        } else {
            Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
        }
        fermenterPatchBatcher.cancel(DEVICE);
        fermenterPatchBatcher.cancel('other');
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
        configureAutomergeStoragePort(null);
        fermenterStore.set({});
        fermenterDependenciesHolder.current = null;
    });

    function renderPanel(hosts?: ComponentProps<typeof DevicePanelHeaderProvider>['hosts']) {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const panel = <FermenterPanel deviceId={DEVICE} />;
        render(
            <QueryClientProvider client={client}>
                {hosts ? <DevicePanelHeaderProvider hosts={hosts}>{panel}</DevicePanelHeaderProvider> : panel}
            </QueryClientProvider>
        );
    }

    /** Draws the panel into a window's header rows and returns the tab row. */
    function renderPanelWithTabRow(): HTMLElement {
        const hosts = {
            preset: document.createElement('div'),
            actions: document.createElement('div'),
            tabs: document.createElement('div'),
        };
        document.body.append(hosts.preset, hosts.actions, hosts.tabs);
        onTestFinished(() => Object.values(hosts).forEach((host) => host.remove()));
        renderPanel(hosts);
        return hosts.tabs;
    }

    function savedPatch() {
        const document = getCrdtDoc<{
            tracks: { tracks: Array<{ devices: Array<{ id: string; deviceState?: unknown }> }> };
        }>('root');
        const device = document?.tracks.tracks.flatMap((track) => track.devices).find(({ id }) => id === DEVICE);
        return fromFermenterDeviceState(device?.deviceState);
    }

    it('keeps the editor scroll region, the macro controls and the preset jump available', () => {
        const tabRow = renderPanelWithTabRow();

        const controls = screen.getByRole('region', { name: 'Fermenter editor controls' });
        const inspector = within(controls).getByRole('region', { name: 'Fermenter inspector' });
        const performance = within(controls).getByRole('complementary', { name: 'Macro rig' });

        expect(within(inspector).getByRole('tabpanel', { name: 'Oscillator' })).toBeInTheDocument();
        expect(within(tabRow).getByRole('tablist', { name: 'Fermenter sections' })).toBeInTheDocument();
        expect(within(tabRow).getByText('Voices unavailable')).toBeInTheDocument();
        expect(within(performance).getByRole('button', { name: 'Brightness' })).toHaveAttribute('aria-pressed', 'true');
        expect(within(performance).getByRole('slider', { name: 'Brightness' })).toBeInTheDocument();
        expect(within(performance).getByRole('list', { name: 'Brightness targets' })).toBeInTheDocument();
        expect(within(performance).getByRole('button', { name: 'Add target' })).toBeInTheDocument();

        expect(controls.tabIndex).toBe(0);
        controls.focus();
        expect(controls).toHaveFocus();

        const presets = screen.getByRole('button', { name: 'Presets' });
        const browser = document.getElementById(presets.getAttribute('aria-controls') ?? '');
        if (!browser || !controls.contains(browser)) {
            throw new Error('Presets must control a list inside the editor scroll region');
        }
        const revealBench = vi.fn();
        Object.defineProperty(browser, 'scrollIntoView', { value: revealBench });
        fireEvent.click(presets);
        expect(browser).toHaveFocus();
        expect(revealBench).toHaveBeenCalledOnce();
        expect(browser).toHaveAccessibleName('Preset bench');
        expect(within(browser).getByRole('textbox', { name: 'Search presets' })).toBeInTheDocument();
    });

    it('saves a typed depth, a changed curve and a removed target with the macro applied', async () => {
        renderPanel();
        const macros = [...getFermenterState(DEVICE).patch.macros];
        fireEvent.click(screen.getByRole('button', { name: 'Space' }));

        fireEvent.change(screen.getByRole('textbox', { name: 'Depth' }), { target: { value: '+20%' } });
        fireEvent.blur(screen.getByRole('textbox', { name: 'Depth' }));

        await waitFor(() => {
            expect(savedPatch()?.macroMappings?.[4]?.targets[0]?.depth).toBe(0.2);
        });
        // Space rests at the middle, so its target sits on the mapping's centre.
        expect(getFermenterState(DEVICE).patch.reverbMix).toBeCloseTo(0.35, 9);
        expect(getFermenterState(DEVICE).patch.macros).toEqual(macros);

        fireEvent.change(screen.getByRole('combobox', { name: 'Curve' }), { target: { value: 'exponential' } });
        await waitFor(() => {
            expect(savedPatch()?.macroMappings?.[4]?.targets[0]?.curve).toBe('exponential');
        });

        fireEvent.click(screen.getByRole('button', { name: 'Remove Reverb' }));
        await waitFor(() => {
            expect(savedPatch()?.macroMappings?.[4]?.targets).toEqual([]);
        });
        expect(savedPatch()?.macroMappings?.[0]).toEqual(DEFAULT_PATCH.macroMappings?.[0]);
    });
});
