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

import {
    AUDIO_MOD_TARGET_NAMES,
    DEFAULT_PATCH,
    ENGINE_NAMES,
    type FermenterPatch,
    WARP_MODE_NAMES,
} from '../../../models/FermenterPatch';
import {
    fromFermenterDeviceState,
    readFermenterPatchFromProjectDevice,
    toFermenterDeviceState,
} from '../../../models/FermenterPatchState';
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

    function seedProjectPatch(patch: FermenterPatch, parameterValues: Record<string, number> = {}) {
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
                            parameterValues,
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

    // A saved project's count is read back as written. The engine truncates it and keeps it within 1 to 4.
    it.each([
        [2.5, 2],
        [0, 1],
        [-3, 1],
        [9, 4],
    ])('offers the layers the engine renders for a stored layer count of %s', (stored, rendered) => {
        seedProjectPatch({ ...DEFAULT_PATCH, numLayers: stored });
        renderPanel();

        const usable = layerKeys().filter((key) => key.getAttribute('aria-disabled') !== 'true');

        expect(usable.map((key) => key.textContent)).toEqual(['1', '2', '3', '4'].slice(0, rendered));
        expect(readProjectPatch()?.numLayers).toBe(stored);
    });

    it('shows a stored unused layer as chosen and unavailable without rewriting the project', () => {
        seedProjectPatch({ ...DEFAULT_PATCH, numLayers: 1, activeLayer: 1 });
        renderPanel();

        expect(layerKey(2)).toHaveAttribute('aria-pressed', 'true');
        expect(layerKey(2)).toHaveAttribute('aria-disabled', 'true');
        expect(layerKey(1)).toHaveAttribute('aria-pressed', 'false');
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

    /** The project's patch as it sounds: the saved snapshot under the parameter writes beside it. */
    function readAudiblePatch(): FermenterPatch {
        const device = trackStore.value?.tracks[0]?.devices[0];
        if (!device) {
            throw new Error('Expected the seeded Fermenter device');
        }
        return readFermenterPatchFromProjectDevice(device);
    }

    it('selects every engine from its key, Wavetable among them', async () => {
        // A chosen engine is recorded in the snapshot and as a parameter value.
        seedProjectPatch({ ...DEFAULT_PATCH, oscEngine: 1 }, { oscEngine: 1 });
        renderPanel();

        for (const [index, name] of ENGINE_NAMES.entries()) {
            fireEvent.click(engineKey(name));

            // An Engine choice is a parameter write, so project truth holds it beside the patch.
            await waitFor(() => expect(readAudiblePatch().oscEngine, name).toBe(index));
            expect(getFermenterState(DEVICE).patch.oscEngine, name).toBe(index);
            expect(engineKey(name)).toHaveAttribute('aria-pressed', 'true');
        }
    });

    it('selects every one of four layers from its key', async () => {
        seedProjectPatch({ ...DEFAULT_PATCH, numLayers: 4, activeLayer: 1 });
        renderPanel();

        for (const index of [0, 1, 2, 3]) {
            fireEvent.click(layerKey(index + 1));

            await waitFor(() => expect(readAudiblePatch().activeLayer).toBe(index));
            expect(layerKey(index + 1)).toHaveAttribute('aria-pressed', 'true');
        }
    });

    it.each([
        [1, 0],
        [2, 1],
        [4, 1],
    ])('says whether layer settings may differ with a layer count of %s', (numLayers, lines) => {
        seedProjectPatch({ ...DEFAULT_PATCH, numLayers });
        renderPanel();

        expect(screen.queryAllByText('Patch settings may differ from individual layers')).toHaveLength(lines);
    });

    it('keeps an unused layer key in the tab order', () => {
        renderPanel();

        expect(layerKey(2)).toHaveAttribute('aria-disabled', 'true');
        expect(layerKey(2).tabIndex).toBe(0);
    });

    it('names both headings and every group of the row and the warp section', () => {
        renderPanel();

        for (const name of ['Warp', 'Audio-rate modulation']) {
            expect(screen.getByRole('heading', { level: 3, name })).toBeInTheDocument();
        }
        for (const name of [
            'Oscillator edit context',
            'Layer',
            'Oscillator engine',
            'Warp mode',
            'Audio-rate target',
        ]) {
            expect(screen.getByRole('group', { name })).toBeInTheDocument();
        }
    });

    const SEEDED_WARP = { warpMode: 5, warpAmount: 0.31, audioModTarget: 2, audioModRate: 700, audioModDepth: 0.62 };

    function readWarp(): typeof SEEDED_WARP {
        const { warpMode, warpAmount, audioModTarget, audioModRate, audioModDepth } = readAudiblePatch();
        return { warpMode, warpAmount, audioModTarget, audioModRate, audioModDepth };
    }

    function slider(name: string) {
        return screen.getByRole('slider', { name });
    }

    it('shows each warp knob its own stored value', () => {
        seedProjectPatch({ ...DEFAULT_PATCH, ...SEEDED_WARP });
        renderPanel();

        expect(slider('Warp amount')).toHaveAttribute('aria-valuenow', '0.31');
        expect(slider('Audio-rate modulation rate')).toHaveAttribute('aria-valuenow', '700');
        expect(slider('Audio-rate modulation depth')).toHaveAttribute('aria-valuenow', '0.62');
    });

    it('writes every warp mode, target and knob to its own project parameter', async () => {
        seedProjectPatch({ ...DEFAULT_PATCH, ...SEEDED_WARP });
        renderPanel();
        let expected = { ...SEEDED_WARP };
        const writes = async (change: Partial<typeof SEEDED_WARP>, act: () => void): Promise<void> => {
            expected = { ...expected, ...change };
            act();
            await waitFor(() => expect(readWarp()).toEqual(expected));
        };
        const pressIn = (group: string, name: string) => () => {
            fireEvent.click(within(screen.getByRole('group', { name: group })).getByRole('button', { name }));
        };
        const stepUp = (name: string) => () => {
            fireEvent.keyDown(slider(name), { key: 'ArrowUp' });
        };

        for (const [index, name] of WARP_MODE_NAMES.entries()) {
            await writes({ warpMode: index }, pressIn('Warp mode', name));
        }
        for (const [index, name] of AUDIO_MOD_TARGET_NAMES.entries()) {
            await writes({ audioModTarget: index }, pressIn('Audio-rate target', name));
        }
        await writes({ warpAmount: 0.32 }, stepUp('Warp amount'));
        await writes({ audioModRate: 701 }, stepUp('Audio-rate modulation rate'));
        await writes({ audioModDepth: 0.63 }, stepUp('Audio-rate modulation depth'));
    });

    it('says on focus why FM does not use the wave shape, with the key still in the tab order', async () => {
        seedProjectPatch({ ...DEFAULT_PATCH, oscEngine: 2 });
        renderPanel();
        const sine = within(screen.getByRole('group', { name: 'Oscillator waveform' })).getByRole('button', {
            name: 'Sine',
        });

        act(() => sine.focus());

        expect(await screen.findByRole('tooltip')).toHaveTextContent('Only Wavetable and Analog use the wave shape.');
        expect(sine).toHaveFocus();
        expect(sine.tabIndex).toBe(0);
    });

    it('names the picture for each engine and keeps Width live only on the one-voice analog square', () => {
        const width = () => screen.getByRole('slider', { name: 'Pulse width' });
        const dial = () => width().querySelector('.rounded-full');
        seedProjectPatch({ ...DEFAULT_PATCH, oscEngine: 1, oscWaveform: 2 });
        const view = renderPanel();

        expect(screen.getByRole('img', { name: 'Oscillator shape, Analog square' })).toBeInTheDocument();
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

        expect(screen.getByRole('img', { name: 'Oscillator shape, FM' })).toBeInTheDocument();
        expect(dial()).toHaveClass('opacity-45');
        expect(width()).toHaveAccessibleDescription("Only the Analog engine's square wave uses Width.");
    });
});
