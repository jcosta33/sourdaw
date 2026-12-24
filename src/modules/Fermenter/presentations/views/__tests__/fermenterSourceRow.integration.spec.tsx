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
import { toFermenterDeviceState } from '../../../models/FermenterPatchState';
import { fermenterStore, getFermenterState } from '../../../stores/fermenterStore';
import { fermenterDependenciesHolder, setFermenterDependencies } from '../../../useCases/fermenterDependencies';
import { fermenterPatchBatcher } from '../../../useCases/fermenterParamBridge/fermenterParamBatcher';
import { getFermenterHandlers } from '../../../useCases/getFermenterHandlers';
import { FermenterPanel } from '../FermenterPanel';

// The suite's tooltip stub prints every reason at rest; these cases are about when it shows.
vi.unmock('#/components/ui/tooltip');

const DEVICE = 'fermenter-source-row';
const NOT_SQUARE = "Only the Analog engine's square wave uses Width.";

describe('Fermenter Source, Unison and Noise', () => {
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
        resetCrdtProjectAuthority('Fermenter source row');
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
        setFermenterDependencies({
            clampDeviceParameterValue,
            persistDevicePatch,
            resolveEligibleDeviceWriteTarget,
            updateDeviceParam: vi.fn(),
            updateDevicePatch: vi.fn(),
            getAllTracks: () => trackStore.value?.tracks ?? [],
        });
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

    function renderPanel(patch: Partial<FermenterPatch>) {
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
                            deviceState: toFermenterDeviceState({ ...DEFAULT_PATCH, ...patch }),
                        },
                    ],
                },
            ],
            selectedTrackId: 'track',
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
        fermenterStore.set({});
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        return render(
            <QueryClientProvider client={client}>
                <FermenterPanel deviceId={DEVICE} />
            </QueryClientProvider>,
            { wrapper: TooltipProvider }
        );
    }

    const knob = (name: string) => screen.getByRole('slider', { name });
    const dial = (name: string) => knob(name).querySelector('.rounded-full');
    const storedValues = () => trackStore.value?.tracks[0]?.devices[0]?.parameterValues;

    it('dims Width in the panel on the Wavetable engine, says why on focus and still sets it', async () => {
        renderPanel({ oscEngine: 0 });
        const width = knob('Pulse width');

        expect(dial('Pulse width')).toHaveClass('opacity-45');
        expect(width).not.toHaveAttribute('aria-disabled');
        expect(width).toHaveAccessibleDescription(NOT_SQUARE);
        act(() => width.focus());
        expect(await screen.findByRole('tooltip')).toHaveTextContent(NOT_SQUARE);

        fireEvent.keyDown(width, { key: 'ArrowUp' });
        fireEvent.keyUp(width, { key: 'ArrowUp' });

        await waitFor(() => expect(storedValues()?.pulseWidth).toBeCloseTo(0.51, 5));
        expect(getFermenterState(DEVICE).patch.pulseWidth).toBeCloseTo(0.51, 5);
    });

    it('routes a Noise level keyboard step to noiseLevel and to nothing else', async () => {
        renderPanel({});
        const control = knob('Noise level');
        const previousPatch = getFermenterState(DEVICE).patch;
        const previousValues = storedValues();
        expect(control).toHaveAttribute('aria-valuenow', '0');

        control.focus();
        fireEvent.keyDown(control, { key: 'ArrowUp' });
        fireEvent.keyUp(control, { key: 'ArrowUp' });

        await waitFor(() => {
            expect(control).toHaveAttribute('aria-valuenow', '0.01');
            expect(getFermenterState(DEVICE).patch.noiseLevel).toBeCloseTo(0.01, 5);
            expect(storedValues()?.noiseLevel).toBeCloseTo(0.01, 5);
        });
        expect({ ...getFermenterState(DEVICE).patch, noiseLevel: 0 }).toEqual(previousPatch);
        expect(storedValues()).toEqual({ ...previousValues, noiseLevel: expect.closeTo(0.01, 5) });
    });

    it('takes the context menu of the Noise level knob, which the row names itself', () => {
        renderPanel({});

        const menu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
        act(() => {
            knob('Noise level').dispatchEvent(menu);
        });

        expect(menu.defaultPrevented).toBe(true);
    });

    it('keeps Width live on the analog square and dimmed on FM', () => {
        const view = renderPanel({ oscEngine: 1, oscWaveform: 2 });

        expect(screen.getByText('Patch waveform model · pulse width not shown')).toBeVisible();
        expect(screen.getByRole('img', { name: 'square oscillator waveform' })).toBeInTheDocument();
        expect(dial('Pulse width')).not.toHaveClass('opacity-45');
        // The knob's MIDI-learn title can describe it, so this asks for the missing reason.
        expect(knob('Pulse width')).not.toHaveAttribute('aria-describedby');

        view.unmount();
        renderPanel({ oscEngine: 2 });

        expect(
            screen.getByText('Stored patch waveform setting · model available for Wavetable and Analog')
        ).toBeVisible();
        expect(dial('Pulse width')).toHaveClass('opacity-45');
    });

    it('shows the engine voice count for a stored fraction and stores nothing until a knob is turned', async () => {
        renderPanel({ unisonVoices: 3.655078125 });

        expect(knob('Voices')).toHaveAttribute('aria-valuenow', '3');
        expect(getFermenterState(DEVICE).patch.unisonVoices).toBe(3.655078125);
        expect(storedValues()).toEqual({});

        fireEvent.keyDown(knob('Voices'), { key: 'ArrowRight' });
        fireEvent.keyUp(knob('Voices'), { key: 'ArrowRight' });

        await waitFor(() => expect(storedValues()?.unisonVoices).toBe(4));
        expect(getFermenterState(DEVICE).patch.unisonVoices).toBe(4);
        expect(knob('Voices')).toHaveAttribute('aria-valuenow', '4');
    });

    it('routes the Brown noise key to the project', async () => {
        renderPanel({});
        const keys = within(screen.getByRole('group', { name: 'Noise colour' }));

        fireEvent.click(keys.getByRole('button', { name: 'Brown' }));

        await waitFor(() => expect(storedValues()?.noiseColor).toBe(2));
    });

    it.each([2, 3, 4, 5, 6])('keeps Source and Noise on engine %s, with no unison', (oscEngine) => {
        renderPanel({ oscEngine });
        const panel = screen.getByRole('tabpanel', { name: 'Oscillator' });

        expect(within(panel).getByRole('group', { name: 'Source' })).toBeInTheDocument();
        expect(within(panel).getByRole('group', { name: 'Noise' })).toBeInTheDocument();
        expect(within(panel).queryByRole('slider', { name: 'Voices' })).not.toBeInTheDocument();
    });

    it("keeps FM's own controls below the row", () => {
        renderPanel({ oscEngine: 2 });

        const noise = screen.getByRole('group', { name: 'Noise' });
        const ratio = screen.getByRole('slider', { name: 'fmRatio1' });

        expect(noise.compareDocumentPosition(ratio) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    });
});
