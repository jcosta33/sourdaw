import { type ComponentProps } from 'react';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { DevicePanelHeaderProvider } from '#/components/daw/DevicePanelHeader';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { resolveEligibleDeviceWriteTarget, type Track, trackStore } from '#/modules/Arrangement/stores';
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
    mutateCrdtDoc,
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
import { readFermenterPatchOwner } from '../../../useCases/readFermenterPatchOwner';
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
        onTestFinished(() => {
            for (const host of Object.values(hosts)) {
                host.remove();
            }
        });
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
        expect(screen.getByText('No targets yet.')).toBeInTheDocument();
        expect(savedPatch()?.macroMappings?.[0]).toEqual(DEFAULT_PATCH.macroMappings?.[0]);
    });

    it('applies an edited target at its own macro’s value and shows it in the row', async () => {
        renderPanel();
        fireEvent.keyDown(screen.getByRole('slider', { name: 'Space' }), { key: 'End' });
        await waitFor(() => {
            expect(savedPatch()?.macros[4]).toBe(1);
        });
        fireEvent.click(screen.getByRole('button', { name: 'Space' }));

        fireEvent.change(screen.getByRole('textbox', { name: 'Depth' }), { target: { value: '+20%' } });
        fireEvent.blur(screen.getByRole('textbox', { name: 'Depth' }));

        await waitFor(() => {
            expect(savedPatch()?.macroMappings?.[4]?.targets[0]?.depth).toBe(0.2);
        });
        expect(getFermenterState(DEVICE).patch.reverbMix).toBeCloseTo(0.55, 9);
        expect(screen.getByRole('button', { name: 'Reverb, +20%, Linear' })).toBeInTheDocument();
        expect(screen.getByRole('textbox', { name: 'Depth' })).toHaveValue('+20%');
    });

    it('turns the Brightness and Motion knobs with a drag on the pad before it is let go', () => {
        renderPanel();
        const rect = { x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 };
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ ...rect, toJSON: () => rect });
        const pad = screen.getByRole('group', { name: 'Motion and Bright pad' });

        fireEvent.pointerDown(pad, { clientX: 80, clientY: 30, pointerId: 1 });

        expect(screen.getByRole('slider', { name: 'Brightness' })).toHaveAttribute('aria-valuetext', '80%');
        expect(screen.getByRole('slider', { name: 'Motion' })).toHaveAttribute('aria-valuetext', '70%');
    });

    /** Types a depth, then drags the pad. jsdom moves no focus on a press, so this blurs as a browser would. */
    function typeThenDragPad() {
        renderPanel();
        const rect = { x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 };
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ ...rect, toJSON: () => rect });
        const writes: string[] = [];
        const read = () => {
            const saved = savedPatch();
            if (!saved) {
                return 'as opened';
            }
            const depth = saved.macroMappings?.[0]?.targets[0]?.depth ?? 'missing';
            return `${depth} at ${saved.macros.slice(0, 2).join(', ')}`;
        };
        let last = read();
        onTestFinished(
            trackStore.subscribe(() => {
                const next = read();
                if (next !== last) {
                    last = next;
                    writes.push(next);
                }
            })
        );

        const depth = screen.getByRole<HTMLInputElement>('textbox', { name: 'Depth' });
        depth.focus();
        fireEvent.change(depth, { target: { value: '+1000 Hz' } });
        const pad = screen.getByRole('group', { name: 'Motion and Bright pad' });
        if (fireEvent.pointerDown(pad, { clientX: 80, clientY: 30, pointerId: 1, button: 0 })) {
            depth.blur();
        }
        fireEvent.pointerMove(pad, { clientX: 90, clientY: 20, pointerId: 1 });
        return { depth, pad, writes };
    }

    it('counts a pad drag made over typed text, and saves the text when the field is left, each once', async () => {
        const { depth, pad, writes } = typeThenDragPad();
        expect(depth).toHaveFocus();
        expect(depth).toHaveValue('+1000 Hz');

        fireEvent.pointerUp(pad, { clientX: 90, clientY: 20, pointerId: 1 });
        await waitFor(() => {
            expect(writes).toEqual(['5910 at 0.9,0.8']);
        });
        expect(depth).toHaveValue('+1000 Hz');
        act(() => depth.blur());

        await waitFor(() => {
            expect(writes).toEqual(['5910 at 0.9,0.8', '1000 at 0.9,0.8']);
        });
    });

    // Edits made within one frame reach the project together, the later one carrying the earlier.
    it('keeps the drag and the typed text when the field is left before the release is written', async () => {
        const { depth, pad, writes } = typeThenDragPad();

        fireEvent.pointerUp(pad, { clientX: 90, clientY: 20, pointerId: 1 });
        act(() => depth.blur());

        await waitFor(() => {
            expect(writes).toEqual(['1000 at 0.9,0.8']);
        });
        expect(depth).toHaveValue('+1000 Hz');
    });

    it('writes each once when the field is left a frame after the release', async () => {
        const { depth, pad, writes } = typeThenDragPad();

        fireEvent.pointerUp(pad, { clientX: 90, clientY: 20, pointerId: 1 });
        await act(
            () =>
                new Promise<void>((resolve) => {
                    requestAnimationFrame(() => resolve());
                })
        );
        act(() => depth.blur());

        await waitFor(() => {
            expect(writes).toEqual(['5910 at 0.9,0.8', '1000 at 0.9,0.8']);
        });
    });

    it('keeps a target’s typed text while its track is moved, and saves it when the field is left', async () => {
        const tracks = trackStore.value!;
        trackStore.set({ ...tracks, tracks: [...tracks.tracks, createTrack({ id: 'b', name: 'B', kind: 'midi' })] });
        flushAutomergeStorageWrites();
        renderPanel();
        const depth = screen.getByRole<HTMLInputElement>('textbox', { name: 'Depth' });
        depth.focus();
        fireEvent.change(depth, { target: { value: '+1000 Hz' } });
        const owner = readFermenterPatchOwner(DEVICE);

        act(() => {
            const first = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root')?.tracks.tracks[0];
            if (!first) {
                throw new Error('Expected a track row');
            }
            // A row already in a document cannot be inserted again, so the move inserts a copy.
            const row = structuredClone(first);
            mutateCrdtDoc<{ tracks: { tracks: Track[] } }>({
                id: 'root',
                changeFn: (doc) => {
                    doc.tracks.tracks.splice(0, 1);
                    doc.tracks.tracks.push(row);
                },
            });
            trackStore.hydrate();
        });

        expect(readFermenterPatchOwner(DEVICE)).not.toBe(owner);
        expect(screen.getByRole('textbox', { name: 'Depth' })).toBe(depth);
        expect(depth).toHaveFocus();
        expect(depth).toHaveValue('+1000 Hz');
        act(() => depth.blur());
        await waitFor(() => {
            expect(savedPatch()?.macroMappings?.[0]?.targets[0]?.depth).toBe(1000);
        });
    });

    it('cancels only the drag on Escape, and keeps the typed text', async () => {
        const { depth, pad, writes } = typeThenDragPad();

        const unclaimed = fireEvent.keyDown(depth, { key: 'Escape' });
        fireEvent.pointerUp(pad, { clientX: 90, clientY: 20, pointerId: 1 });

        expect(unclaimed).toBe(false);
        expect(depth).toHaveFocus();
        expect(depth).toHaveValue('+1000 Hz');
        expect(writes).toEqual([]);
        act(() => depth.blur());
        await waitFor(() => {
            expect(writes).toEqual(['1000 at 0.5,0.5']);
        });
    });

    it('saves no undo step for a macro turn or a target edit, unlike an engine choice', async () => {
        registerDeviceEnginePorts();
        renderPanel();
        const steps = () => undoStore.value?.past.length ?? 0;

        fireEvent.keyDown(screen.getByRole('slider', { name: 'Space' }), { key: 'End' });
        await waitFor(() => {
            expect(savedPatch()?.macros[4]).toBe(1);
        });
        fireEvent.click(screen.getByRole('button', { name: 'Space' }));
        fireEvent.click(screen.getByRole('button', { name: 'Add target' }));
        fireEvent.change(screen.getByRole('textbox', { name: 'Max' }), { target: { value: '90%' } });
        fireEvent.blur(screen.getByRole('textbox', { name: 'Max' }));
        await waitFor(() => {
            expect(savedPatch()?.macroMappings?.[4]?.targets[1]?.max).toBe(0.9);
        });
        fireEvent.click(screen.getByRole('button', { name: 'Remove Osc Level' }));
        await waitFor(() => {
            expect(savedPatch()?.macroMappings?.[4]?.targets).toHaveLength(1);
        });
        expect(steps()).toBe(0);

        const engines = screen.getByRole('group', { name: 'Oscillator engine' });
        fireEvent.click(within(engines).getByRole('button', { name: 'Analog' }));

        await waitFor(() => {
            expect(steps()).toBe(1);
        });
    });

    it.each(['pointerUp', 'pointerCancel', 'lostPointerCapture'] as const)(
        'shows Brightness and Motion’s values in place of their names until the pad drag ends by %s',
        async (end) => {
            renderPanel();
            const rect = { x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 };
            vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ ...rect, toJSON: () => rect });
            const pad = screen.getByRole('group', { name: 'Motion and Bright pad' });
            const dragged = () =>
                Array.from(document.querySelectorAll('[data-macro-unit][data-pad-dragging]'), (unit) =>
                    unit.getAttribute('data-macro-unit')
                );
            expect(dragged()).toEqual([]);

            fireEvent.pointerDown(pad, { clientX: 80, clientY: 30, pointerId: 1 });

            expect(dragged()).toEqual(['Brightness', 'Motion']);
            const unit = screen.getByRole('button', { name: 'Motion' }).closest('[data-macro-unit]')!;
            expect(screen.getByRole('button', { name: 'Motion' })).toHaveClass(
                'group-data-[pad-dragging]/macro:opacity-0'
            );
            expect(unit.querySelector('span[aria-hidden]:last-child')).toHaveClass(
                'group-data-[pad-dragging]/macro:opacity-100'
            );

            fireEvent[end](pad, { clientX: 80, clientY: 30, pointerId: 1 });

            await waitFor(() => {
                expect(dragged()).toEqual([]);
            });
        }
    );
});
