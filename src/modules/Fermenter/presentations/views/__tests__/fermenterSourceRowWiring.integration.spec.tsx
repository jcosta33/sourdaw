/**
 * The Source, Unison and Noise controls through the whole panel: the real knobs, the project, undo history
 * and MIDI learn.
 */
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
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import { clearUndoHistory } from '#/modules/Command/useCases';
import { midiLearnStore } from '#/modules/ControlSurface/stores';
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

// MIDI learn is offered only where there is MIDI input, which jsdom lacks.
vi.mock('#/utils/platformCapabilities', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/utils/platformCapabilities')>();
    return {
        ...actual,
        getPlatformCapabilities: () => ({ ...actual.getPlatformCapabilities(), hasMidiInput: true }),
    };
});

const DEVICE = 'fermenter-source-wiring';

/** Every knob of the row, each seeded with a value no other knob has, and what one arrow press up stores. */
const KNOBS = [
    ['Level', 'oscLevel', 0.6, 0.61],
    ['Coarse', 'oscCoarse', 3, 4],
    ['Fine', 'oscFine', 7, 7.1],
    ['Pulse width', 'pulseWidth', 0.3, 0.31],
    ['Voices', 'unisonVoices', 5, 6],
    ['Detune', 'unisonDetune', 40, 41],
    ['Spread', 'unisonSpread', 0.2, 0.21],
    ['Noise level', 'noiseLevel', 0.45, 0.46],
] as const;

const SEEDED: Partial<FermenterPatch> = {
    oscLevel: 0.6,
    oscCoarse: 3,
    oscFine: 7,
    pulseWidth: 0.3,
    unisonVoices: 5,
    unisonDetune: 40,
    unisonSpread: 0.2,
    noiseLevel: 0.45,
};

describe('Fermenter Source, Unison and Noise wiring', () => {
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
        resetCrdtProjectAuthority('Fermenter source wiring');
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
        clearUndoHistory();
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
    const group = (name: string) => within(screen.getByRole('group', { name }));
    const colourKey = (name: string) => group('Noise colour').getByRole('button', { name });
    const storedValues = () => trackStore.value?.tracks[0]?.devices[0]?.parameterValues;
    const historyDepth = () => undoStore.value?.past.length ?? 0;

    function pressUp(name: string): void {
        const control = knob(name);
        control.focus();
        fireEvent.keyDown(control, { key: 'ArrowUp' });
        fireEvent.keyUp(control, { key: 'ArrowUp' });
    }

    it('shows each knob its own stored value', () => {
        renderPanel(SEEDED);

        for (const [name, , stored] of KNOBS) {
            expect(knob(name)).toHaveAttribute('aria-valuenow', String(stored));
        }
    });

    it.each(KNOBS)(
        'writes a step of %s to %s and to nothing else, with no undo step',
        async (name, key, stored, up) => {
            renderPanel(SEEDED);
            const before = getFermenterState(DEVICE).patch;
            const depth = historyDepth();

            pressUp(name);

            await waitFor(() => expect(storedValues()?.[key]).toBeCloseTo(up, 5));
            expect(storedValues()).toEqual({ [key]: expect.closeTo(up, 5) });
            expect({ ...getFermenterState(DEVICE).patch, [key]: stored }).toEqual(before);
            expect(historyDepth()).toBe(depth);
        }
    );

    it.each([
        ['White', 0, 2],
        ['Pink', 1, 0],
        ['Brown', 2, 0],
    ])('writes %s as noise colour %s and to nothing else, with no undo step', async (name, colour, from) => {
        renderPanel({ noiseColor: from });
        const before = getFermenterState(DEVICE).patch;
        const depth = historyDepth();

        fireEvent.click(colourKey(name));

        await waitFor(() => expect(storedValues()?.noiseColor).toBe(colour));
        expect(storedValues()).toEqual({ noiseColor: colour });
        expect({ ...getFermenterState(DEVICE).patch, noiseColor: from }).toEqual(before);
        expect(historyDepth()).toBe(depth);
        expect(colourKey(name)).toHaveAttribute('aria-pressed', 'true');
    });

    it('saves one undo step for a waveform choice, unlike the knobs', async () => {
        renderPanel({});
        const depth = historyDepth();

        fireEvent.click(group('Oscillator waveform').getByRole('button', { name: 'Triangle' }));

        await waitFor(() => expect(historyDepth()).toBe(depth + 1));
    });

    it('stores the Triangle waveform as 3', async () => {
        renderPanel({});

        fireEvent.click(group('Oscillator waveform').getByRole('button', { name: 'Triangle' }));

        await waitFor(() => expect(storedValues()?.oscWaveform).toBe(3));
        expect(getFermenterState(DEVICE).patch.oscWaveform).toBe(3);
    });

    it.each(KNOBS)('arms MIDI learn on %s for %s', (name, key) => {
        renderPanel({});

        fireEvent.contextMenu(knob(name));

        expect(midiLearnStore.value?.learningTarget).toEqual({
            targetType: 'fermenterGlobalParam',
            deviceId: DEVICE,
            paramId: key,
        });
        fireEvent.contextMenu(knob(name));
        expect(midiLearnStore.value?.isLearning).toBe(false);
    });

    /** What only one engine draws: its unison knobs, or a control or heading of its own. */
    const OWN_PARTS = {
        unison: () => screen.queryByRole('slider', { name: 'Voices' }),
        fm: () => screen.queryByRole('slider', { name: 'Operator 1 ratio' }),
        string: () => screen.queryByRole('slider', { name: 'String damping' }),
        granular: () => screen.queryByRole('group', { name: 'Grains' }),
        additive: () => screen.queryByRole('slider', { name: 'Additive partials' }),
        sampler: () => screen.queryByRole('slider', { name: 'Sampler start' }),
    };

    it.each([
        ['Wavetable', 0, 'unison'],
        ['Analog', 1, 'unison'],
        ['FM', 2, 'fm'],
        ['String', 3, 'string'],
        ['Granular', 4, 'granular'],
        ['Additive', 5, 'additive'],
        ['Sampler', 6, 'sampler'],
    ])("shows Source, Noise and the parts of %s, and no other engine's", (_name, oscEngine, own) => {
        renderPanel({ oscEngine });

        expect(screen.getByRole('group', { name: 'Source' })).toBeInTheDocument();
        expect(screen.getByRole('group', { name: 'Noise' })).toBeInTheDocument();
        expect(screen.getByRole('group', { name: 'Oscillator waveform' })).toBeInTheDocument();
        // A shape is calculated for four engines. The other three show their output, of which there is none yet.
        const playsOutput = ['string', 'granular', 'sampler'].includes(own);
        expect(screen.queryByRole('img', { name: /^Oscillator shape/u }) !== null).toBe(!playsOutput);
        expect(screen.queryByText('Output picture unavailable') !== null).toBe(playsOutput);
        expect(screen.queryByRole('group', { name: 'Unison' }) !== null).toBe(own === 'unison');
        const shown = Object.entries(OWN_PARTS)
            .filter(([, find]) => find() !== null)
            .map(([part]) => part);
        expect(shown).toEqual([own]);
    });

    // The engine plays whole voices, so a Shift step or a Shift drag has to move by one.
    describe('Voices', () => {
        const voices = () => knob('Voices');
        const patchVoices = () => getFermenterState(DEVICE).patch.unisonVoices;

        function shiftPress(key: 'ArrowUp' | 'ArrowDown'): void {
            voices().focus();
            fireEvent.keyDown(voices(), { key, shiftKey: true });
            fireEvent.keyUp(voices(), { key, shiftKey: true });
        }

        /** What the patch holds and the knob shows, read once the project stores `count`. */
        async function voicesOnceStored(count: number) {
            await waitFor(() => expect(storedValues()?.unisonVoices).toBe(count));
            return { patch: patchVoices(), knob: voices().getAttribute('aria-valuenow') };
        }

        const everywhere = (count: number) => ({ patch: count, knob: String(count) });

        it('steps one voice at a time with Shift', async () => {
            renderPanel({ unisonVoices: 6 });

            shiftPress('ArrowUp');
            expect(await voicesOnceStored(7)).toEqual(everywhere(7));
            shiftPress('ArrowUp');
            expect(await voicesOnceStored(8)).toEqual(everywhere(8));
            shiftPress('ArrowDown');
            expect(await voicesOnceStored(7)).toEqual(everywhere(7));
        });

        it.each([
            [2.5, 'ArrowUp', 3],
            [2.5, 'ArrowDown', 1],
            [0, 'ArrowUp', 2],
            [99, 'ArrowDown', 15],
        ] as const)('steps from a stored %s with Shift and %s to %s', async (stored, key, count) => {
            renderPanel({ unisonVoices: stored });

            shiftPress(key);

            expect(await voicesOnceStored(count)).toEqual(everywhere(count));
        });

        it.each([
            [0, 'ArrowDown', 'ArrowUp', 2],
            [1, 'ArrowDown', 'ArrowUp', 2],
            [16, 'ArrowUp', 'ArrowDown', 15],
            [99, 'ArrowUp', 'ArrowDown', 15],
        ] as const)(
            'leaves a stored %s alone with Shift and %s at the end of the range',
            async (stored, outward, inward, count) => {
                renderPanel({ unisonVoices: stored });

                shiftPress(outward);

                expect(patchVoices()).toBe(stored);
                shiftPress(inward);
                expect(await voicesOnceStored(count)).toEqual(everywhere(count));
            }
        );

        it.each([
            ['a slow drag', false, 20],
            ['a slow drag with Shift', true, 200],
        ])('keeps counting from where %s began, in whole voices', async (_drag, shiftKey, height) => {
            renderPanel({ unisonVoices: 6 });
            const control = voices();
            Object.defineProperty(control, 'setPointerCapture', { value: vi.fn() });
            const written: number[] = [];

            fireEvent.pointerDown(control, { button: 0, pointerId: 1, clientY: 300 });
            for (let moved = 1; moved <= height; moved++) {
                fireEvent.pointerMove(control, { pointerId: 1, clientY: 300 - moved, shiftKey });
                written.push(patchVoices());
            }
            fireEvent.pointerUp(control, { pointerId: 1, clientY: 300 - height, shiftKey });

            expect([...new Set(written)]).toEqual([6, 7, 8]);
            expect(await voicesOnceStored(8)).toEqual(everywhere(8));
        });
    });

    describe('focus', () => {
        const engineKey = (name: string) => group('Oscillator engine').getByRole('button', { name });

        it.each(['Level', 'Pulse width', 'Noise level'])(
            'stays on the %s knob while the engine takes Unison away and brings it back',
            async (name) => {
                renderPanel({});
                const control = knob(name);
                act(() => control.focus());

                fireEvent.click(engineKey('FM'));
                await waitFor(() => expect(screen.queryByRole('slider', { name: 'Voices' })).not.toBeInTheDocument());
                expect(knob(name)).toBe(control);
                expect(control).toHaveFocus();

                fireEvent.click(engineKey('Wavetable'));
                await waitFor(() => expect(screen.getByRole('slider', { name: 'Voices' })).toBeInTheDocument());
                expect(knob(name)).toBe(control);
                expect(control).toHaveFocus();
            }
        );

        const THERE_AND_BACK = ['Analog', 'Wavetable'];

        async function chooseEngine(engine: string): Promise<void> {
            fireEvent.click(engineKey(engine));
            await waitFor(() => expect(engineKey(engine)).toHaveAttribute('aria-pressed', 'true'));
        }

        it.each(['Voices', 'Detune', 'Spread'])(
            'stays on the %s knob while the engine changes between Wavetable and Analog',
            async (name) => {
                renderPanel({});
                const control = knob(name);
                act(() => control.focus());

                for (const engine of THERE_AND_BACK) {
                    await chooseEngine(engine);
                    expect(control).toBeInTheDocument();
                    expect(control).toHaveFocus();
                }
            }
        );

        it('stays on a noise colour key while the engine changes between Wavetable and Analog', async () => {
            renderPanel({});
            const pink = colourKey('Pink');
            act(() => pink.focus());

            for (const engine of THERE_AND_BACK) {
                await chooseEngine(engine);
                expect(pink).toBeInTheDocument();
                expect(pink).toHaveFocus();
            }
        });

        it('stays on the Voices knob while its value changes', async () => {
            renderPanel({});
            const voices = knob('Voices');

            pressUp('Voices');

            await waitFor(() => expect(voices).toHaveAttribute('aria-valuenow', '2'));
            expect(knob('Voices')).toBe(voices);
            expect(voices).toHaveFocus();
        });

        it('stays on the noise colour key that was pressed', async () => {
            renderPanel({});
            const brown = colourKey('Brown');
            act(() => brown.focus());

            fireEvent.click(brown);

            await waitFor(() => expect(brown).toHaveAttribute('aria-pressed', 'true'));
            expect(colourKey('Brown')).toBe(brown);
            expect(brown).toHaveFocus();
        });
    });
});
