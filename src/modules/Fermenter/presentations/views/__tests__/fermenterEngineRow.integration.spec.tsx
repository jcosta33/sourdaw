import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { TooltipProvider } from '#/components/ui/tooltip';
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
import {
    setNotificationEventBus,
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
} from '#/utils/Notification/notificationEventBus';

import { DEFAULT_PATCH, type FermenterPatch } from '../../../models/FermenterPatch';
import { fromFermenterDeviceState, toFermenterDeviceState } from '../../../models/FermenterPatchState';
import { fermenterStore, getFermenterState } from '../../../stores/fermenterStore';
import { fermenterDependenciesHolder, setFermenterDependencies } from '../../../useCases/fermenterDependencies';
import { fermenterPatchBatcher } from '../../../useCases/fermenterParamBridge/fermenterParamBatcher';
import { getFermenterHandlers } from '../../../useCases/getFermenterHandlers';
import { FermenterPanel } from '../FermenterPanel';

// The suite's tooltip stub prints every reason at rest; these cases are about when it shows.
vi.unmock('#/components/ui/tooltip');

const DEVICE = 'fermenter-engine-row';

function readProjectPatch(deviceId = DEVICE): FermenterPatch | undefined {
    const document = getCrdtDoc<{
        tracks: { tracks: Array<{ devices: Array<{ id: string; deviceState?: unknown }> }> };
    }>('root');
    const device = document?.tracks.tracks
        .flatMap((track) => track.devices)
        .find((candidate) => candidate.id === deviceId);
    return fromFermenterDeviceState(device?.deviceState) ?? undefined;
}

describe('Fermenter engine row', () => {
    beforeEach(async () => {
        fillActionDispatchRegisteredPorts();
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        registerDeviceEnginePorts();
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: async () => undefined });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Fermenter engine row');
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
            </QueryClientProvider>,
            { wrapper: TooltipProvider }
        );
    }

    function layerKeys() {
        return within(screen.getByRole('group', { name: 'Layer' })).getAllByRole('button');
    }

    function layerKey(number: number) {
        return within(screen.getByRole('group', { name: 'Layer' })).getByRole('button', { name: `Layer ${number}` });
    }

    function engineKey(name: string) {
        return within(screen.getByRole('group', { name: 'Oscillator engine' })).getByRole('button', { name });
    }

    it('offers all four layers and every engine at the head of the Oscillator tab', () => {
        renderPanel();

        expect(layerKeys().map((key) => key.getAttribute('aria-label'))).toEqual([
            'Layer 1',
            'Layer 2',
            'Layer 3',
            'Layer 4',
        ]);
        expect(layerKey(1)).toHaveAttribute('aria-pressed', 'true');
        expect(
            within(screen.getByRole('group', { name: 'Oscillator engine' }))
                .getAllByRole('button')
                .map((key) => key.textContent)
        ).toEqual(['Wavetable', 'Analog', 'FM', 'String', 'Granular', 'Additive', 'Sampler']);
        expect(engineKey('Wavetable')).toHaveAttribute('aria-pressed', 'true');
        expect(screen.queryByText('Patch settings may differ from individual layers')).not.toBeInTheDocument();
    });

    it('chooses a used layer and writes it to the project', async () => {
        seedProjectPatch({ ...DEFAULT_PATCH, numLayers: 3 });
        renderPanel();

        fireEvent.click(layerKey(3));

        await waitFor(() => {
            expect(layerKey(3)).toHaveAttribute('aria-pressed', 'true');
            expect(readProjectPatch()?.activeLayer).toBe(2);
        });
        expect(layerKey(1)).toHaveAttribute('aria-pressed', 'false');
        expect(screen.getByText('Patch settings may differ from individual layers')).toBeVisible();
    });

    it('keeps an unused layer in the tab order, gives its reason, and changes nothing when pressed', async () => {
        seedProjectPatch({ ...DEFAULT_PATCH, numLayers: 2 });
        renderPanel();
        const unused = layerKey(3);

        expect(unused).not.toBeDisabled();
        expect(unused).toHaveAttribute('aria-disabled', 'true');
        expect(unused).toHaveAccessibleDescription('Layer 3 is not in use. Add it on the Layers tab.');
        expect(layerKey(2)).not.toHaveAttribute('aria-disabled');
        expect(layerKey(2)).not.toHaveAccessibleDescription();

        act(() => unused.focus());
        expect(await screen.findByRole('tooltip')).toHaveTextContent(
            'Layer 3 is not in use. Add it on the Layers tab.'
        );
        expect(unused).toHaveFocus();
        expect(unused).toHaveAccessibleDescription('Layer 3 is not in use. Add it on the Layers tab.');
        expect(unused.parentElement?.closest('[aria-describedby]')).toBeNull();

        // A finger does not hover, so a tap has to open the reason by itself.
        act(() => unused.blur());
        await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
        fireEvent.pointerDown(unused, { pointerType: 'touch', pointerId: 1 });
        fireEvent.pointerUp(unused, { pointerType: 'touch', pointerId: 1 });
        fireEvent.click(unused);
        expect(await screen.findByRole('tooltip')).toHaveTextContent(
            'Layer 3 is not in use. Add it on the Layers tab.'
        );

        expect(getFermenterState(DEVICE).patch.activeLayer).toBe(0);
        expect(unused).toHaveAttribute('aria-pressed', 'false');
        flushAutomergeStorageWrites();
        expect(readProjectPatch()?.activeLayer).toBe(0);
    });

    it('shows a stored unused layer as chosen and unavailable without rewriting the project', () => {
        seedProjectPatch({ ...DEFAULT_PATCH, numLayers: 1, activeLayer: 1 });
        renderPanel();

        expect(layerKey(2)).toHaveAttribute('aria-pressed', 'true');
        expect(layerKey(2)).toHaveAttribute('aria-disabled', 'true');
        expect(screen.getByText('Patch settings may differ from individual layers')).toBeVisible();
        expect(readProjectPatch()?.activeLayer).toBe(1);
    });

    it('shows Layer 1 chosen after the layer count drops below the chosen layer', async () => {
        seedProjectPatch({ ...DEFAULT_PATCH, numLayers: 2, activeLayer: 1 });
        renderPanel();
        fireEvent.click(screen.getByRole('tab', { name: 'Layers' }));
        fireEvent.click(screen.getByRole('button', { name: 'Decrease layer count' }));
        await waitFor(() => expect(readProjectPatch()?.activeLayer).toBe(0));

        fireEvent.click(screen.getByRole('tab', { name: 'Oscillator' }));

        expect(layerKey(1)).toHaveAttribute('aria-pressed', 'true');
        expect(layerKey(2)).toHaveAttribute('aria-pressed', 'false');
        expect(layerKey(2)).toHaveAttribute('aria-disabled', 'true');
        expect(screen.queryByText('Patch settings may differ from individual layers')).not.toBeInTheDocument();
    });

    it.each([
        ['Analog', 1],
        ['FM', 2],
        ['String', 3],
        ['Granular', 4],
        ['Additive', 5],
        ['Sampler', 6],
    ])('selects the %s engine from its key', async (name, index) => {
        renderPanel();

        fireEvent.click(engineKey(name));

        // An Engine choice is a parameter write, so project truth holds it beside the patch.
        await waitFor(() => expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues.oscEngine).toBe(index));
        expect(getFermenterState(DEVICE).patch.oscEngine).toBe(index);
        expect(engineKey(name)).toHaveAttribute('aria-pressed', 'true');
        expect(engineKey('Wavetable')).toHaveAttribute('aria-pressed', 'false');
    });

    it('qualifies the waveform model for each engine and keeps Width live only on the one-voice analog square', () => {
        const width = () => screen.getByRole('slider', { name: 'Pulse width' });
        const dial = () => width().querySelector('.rounded-full');
        seedProjectPatch({ ...DEFAULT_PATCH, oscEngine: 1, oscWaveform: 2 });
        const view = renderPanel();

        expect(screen.getByText('Patch waveform model · pulse width not shown')).toBeVisible();
        expect(screen.getByRole('img', { name: 'square oscillator waveform' })).toBeInTheDocument();
        expect(dial()).not.toHaveClass('opacity-45');
        // The knob's MIDI-learn title can describe it, so this asks for the missing reason.
        expect(width()).not.toHaveAttribute('aria-describedby');

        view.unmount();
        seedProjectPatch({ ...DEFAULT_PATCH, oscEngine: 1, oscWaveform: 2, unisonVoices: 3 });
        const inUnison = renderPanel();

        expect(dial()).toHaveClass('opacity-45');
        expect(width()).toHaveAccessibleDescription('No effect while Unison has more than one voice.');

        inUnison.unmount();
        seedProjectPatch({ ...DEFAULT_PATCH, oscEngine: 2 });
        renderPanel();

        expect(
            screen.getByText('Stored patch waveform setting · model available for Wavetable and Analog')
        ).toBeVisible();
        expect(dial()).toHaveClass('opacity-45');
        expect(width()).toHaveAccessibleDescription("Only the Analog engine's square wave uses Width.");
    });
});
