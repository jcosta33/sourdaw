/**
 * A drag on the scene morph pad through the panel: each sample reaches the project outside the undo history, and
 * a drag that is called off puts back the patch held at the press, never into another device.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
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
import { isDragGestureActive } from '#/utils/UI/activeDragGesture';

import {
    cloneFermenterPatch,
    fermenterPatchesEqual,
    readFermenterPatchFromProjectDevice,
} from '../../../models/FermenterPatchState';
import { fermenterStore, getFermenterState } from '../../../stores/fermenterStore';
import { beginFermenterMorphGesture } from '../../../useCases/beginFermenterMorphGesture';
import { fermenterDependenciesHolder, setFermenterDependencies } from '../../../useCases/fermenterDependencies';
import { fermenterPatchBatcher } from '../../../useCases/fermenterParamBridge/fermenterParamBatcher';
import { setFermenterParamWithAudio } from '../../../useCases/fermenterParamBridge/setFermenterParamWithAudio';
import { getFermenterHandlers } from '../../../useCases/getFermenterHandlers';
import { FermenterPanel } from '../FermenterPanel';

const DEVICE = 'fermenter-scene-morph';

function projectPatch() {
    const device = trackStore.value?.tracks[0]?.devices[0];
    if (!device) {
        throw new Error('Expected the device in the project');
    }
    return readFermenterPatchFromProjectDevice(device);
}

describe('Fermenter scene morph drag', () => {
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
        resetCrdtProjectAuthority('Fermenter scene morph drag');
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
                        {
                            id: DEVICE,
                            type: 'fermenter',
                            name: 'Fermenter',
                            bypassed: false,
                            parameterValues: { filterCutoff: 1234 },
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
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
        configureAutomergeStoragePort(null);
        fermenterStore.set({});
        fermenterDependenciesHolder.current = null;
    });

    function openPad(): HTMLElement {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        render(
            <QueryClientProvider client={client}>
                <FermenterPanel deviceId={DEVICE} />
            </QueryClientProvider>
        );
        fireEvent.click(screen.getByRole('tab', { name: 'Scene Morph' }));
        const pad = screen.getByRole('group', { name: 'Scene morph' });
        pad.getBoundingClientRect = () => new DOMRect(0, 0, 500, 200);
        return pad;
    }

    /** Drags to the pad's top right corner and waits for the project to hold that sound. */
    async function dragToCorner() {
        const pad = openPad();
        const held = cloneFermenterPatch(getFermenterState(DEVICE).patch);
        fireEvent.pointerDown(pad, { clientX: 500, clientY: 0, pointerId: 1 });
        await waitFor(() => expect(projectPatch().name).toBe('Transform'));
        expect(fermenterPatchesEqual(projectPatch(), held)).toBe(false);
        return { pad, held };
    }

    /** Whether the saved project and the live panel each hold this patch. */
    const holdersOf = (patch: ReturnType<typeof projectPatch>) => ({
        project: fermenterPatchesEqual(projectPatch(), patch),
        panel: fermenterPatchesEqual(getFermenterState(DEVICE).patch, patch),
    });
    const BOTH = { project: true, panel: true };

    it('writes nothing when the tab is opened', () => {
        openPad();

        expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues).toEqual({ filterCutoff: 1234 });
        expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toBeUndefined();
    });

    it('keeps a released drag, without an undo entry', async () => {
        const historyDepth = undoStore.value?.past.length ?? 0;
        const { pad } = await dragToCorner();

        fireEvent.pointerUp(pad, { clientX: 500, clientY: 0, pointerId: 1 });

        expect(projectPatch().name).toBe('Transform');
        expect(undoStore.value?.past.length ?? 0).toBe(historyDepth);
    });

    const PAGE_LEAVES = [
        { leaving: 'the window loses focus', leave: () => fireEvent.blur(window) },
        {
            leaving: 'the page is hidden',
            leave: () => {
                vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
                fireEvent(document, new Event('visibilitychange'));
            },
        },
    ];

    it.each(PAGE_LEAVES)('ends the drag and keeps what it reached when $leaving', async ({ leave }) => {
        const { pad } = await dragToCorner();
        const reached = cloneFermenterPatch(getFermenterState(DEVICE).patch);

        leave();
        expect(isDragGestureActive()).toBe(false);

        fireEvent.pointerMove(pad, { clientX: 0, clientY: 200, pointerId: 1 });
        fireEvent.pointerUp(pad, { clientX: 0, clientY: 200, pointerId: 1 });
        fireEvent.lostPointerCapture(pad, { pointerId: 1 });

        await waitFor(() => expect(holdersOf(reached)).toEqual(BOTH));
    });

    it('puts the held patch back on Escape', async () => {
        const { held } = await dragToCorner();

        fireEvent.keyDown(window, { key: 'Escape' });

        await waitFor(() => expect(holdersOf(held)).toEqual(BOTH));
        expect(isDragGestureActive()).toBe(false);
    });

    /** A change from outside the drag, such as a mapped hardware knob, once the project holds it. */
    async function changeElsewhere(key: 'layerPan' | 'reverbMix' | 'filterCutoff', value: number): Promise<void> {
        act(() => setFermenterParamWithAudio(DEVICE, key, value));
        await waitFor(() => expect(projectPatch()[key]).toBe(value));
    }

    it('keeps a parameter the drag left alone and another source changed, on Escape', async () => {
        const { held } = await dragToCorner();
        expect(projectPatch().layerPan).toBe(held.layerPan);
        await changeElsewhere('layerPan', 0.5);

        fireEvent.keyDown(window, { key: 'Escape' });

        await waitFor(() => expect(holdersOf({ ...held, layerPan: 0.5 })).toEqual(BOTH));
    });

    it.each([
        ['filterCutoff', 4321],
        ['reverbMix', 0.9],
    ] as const)('keeps %s, which the drag moved and another source then changed, on Escape', async (key, value) => {
        const { held } = await dragToCorner();
        expect(projectPatch()[key]).not.toBe(held[key]);
        await changeElsewhere(key, value);

        fireEvent.keyDown(window, { key: 'Escape' });

        await waitFor(() => expect(holdersOf({ ...held, [key]: value })).toEqual(BOTH));
    });

    it('writes nothing on cancel when no field would change', () => {
        openPad();
        const morph = beginFermenterMorphGesture(DEVICE);
        morph.apply(cloneFermenterPatch(getFermenterState(DEVICE).patch));
        const schedule = vi.spyOn(fermenterPatchBatcher, 'schedule');

        morph.revert();

        expect(schedule).not.toHaveBeenCalled();
    });

    it('puts the held patch back when the pointer capture is lost', async () => {
        const { pad, held } = await dragToCorner();

        fireEvent.lostPointerCapture(pad, { pointerId: 1 });

        await waitFor(() => expect(holdersOf(held)).toEqual(BOTH));
    });

    it('writes a key’s move to the project, without an undo entry', async () => {
        const historyDepth = undoStore.value?.past.length ?? 0;
        openPad();
        const held = cloneFermenterPatch(getFermenterState(DEVICE).patch);

        fireEvent.keyDown(screen.getByRole('slider', { name: 'Scene morph X' }), { key: 'End' });

        await waitFor(() => expect(projectPatch().name).toBe('Transform'));
        expect(fermenterPatchesEqual(projectPatch(), held)).toBe(false);
        expect(undoStore.value?.past.length ?? 0).toBe(historyDepth);
        expect(isDragGestureActive()).toBe(false);
    });

    it('rests again, unwritten, for a device that took the keyed one’s id', async () => {
        openPad();
        fireEvent.keyDown(screen.getByRole('slider', { name: 'Scene morph X' }), { key: 'End' });
        await waitFor(() => expect(projectPatch().name).toBe('Transform'));
        const raw = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root')?.tracks.tracks[0]?.devices[0];
        if (!raw) {
            throw new Error('Expected the device in the project');
        }
        const replacement = { ...structuredClone(raw), parameterValues: { filterCutoff: 300 } };
        delete replacement.deviceState;

        act(() => {
            mutateCrdtDoc<{ tracks: { tracks: Track[] } }>({
                id: 'root',
                changeFn: (doc) => {
                    const track = doc.tracks.tracks[0];
                    if (track) {
                        track.devices[0] = replacement;
                    }
                },
            });
            trackStore.hydrate();
        });

        await waitFor(() =>
            expect(screen.getByRole('slider', { name: 'Scene morph X' })).toHaveAttribute(
                'aria-valuetext',
                'Left to right 50%, not applied'
            )
        );
        expect(getFermenterState(DEVICE).patch.filterCutoff).toBe(300);
    });

    it('writes nothing into a device that took the dragged one’s id', async () => {
        const { pad } = await dragToCorner();
        const raw = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root')?.tracks.tracks[0]?.devices[0];
        if (!raw) {
            throw new Error('Expected the device in the project');
        }
        const replacement = { ...structuredClone(raw), parameterValues: { filterCutoff: 300 } };
        delete replacement.deviceState;

        act(() => {
            mutateCrdtDoc<{ tracks: { tracks: Track[] } }>({
                id: 'root',
                changeFn: (doc) => {
                    const track = doc.tracks.tracks[0];
                    if (track) {
                        track.devices[0] = replacement;
                    }
                },
            });
            trackStore.hydrate();
        });
        fireEvent.pointerMove(pad, { clientX: 0, clientY: 200, pointerId: 1 });
        fireEvent.keyDown(window, { key: 'Escape' });

        // A write reaches the panel's store at once, ahead of the frame that commits it.
        expect(getFermenterState(DEVICE).patch.filterCutoff).toBe(300);
        expect(isDragGestureActive()).toBe(false);
    });
});
