/**
 * A drag on the filter picture through the panel: it writes what the knobs write, and like them adds nothing to
 * the undo history.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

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

import { fermenterStore, getFermenterState } from '../../../stores/fermenterStore';
import { fermenterDependenciesHolder, setFermenterDependencies } from '../../../useCases/fermenterDependencies';
import { fermenterPatchBatcher } from '../../../useCases/fermenterParamBridge/fermenterParamBatcher';
import { setFermenterParamWithAudio } from '../../../useCases/fermenterParamBridge/setFermenterParamWithAudio';
import { getFermenterHandlers } from '../../../useCases/getFermenterHandlers';
import { readFermenterPatchOwner } from '../../../useCases/readFermenterPatchOwner';
import { FermenterPanel } from '../FermenterPanel';

const DEVICE = 'fermenter-filter-drag';

const projectValues = () => trackStore.value?.tracks[0]?.devices[0]?.parameterValues;

describe('Fermenter filter picture drag', () => {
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
        resetCrdtProjectAuthority('Fermenter filter drag');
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
                            parameterValues: { filterCutoff: 1000 },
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

    function startDrag(): HTMLElement {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        render(
            <QueryClientProvider client={client}>
                <FermenterPanel deviceId={DEVICE} />
            </QueryClientProvider>
        );
        fireEvent.click(screen.getByRole('tab', { name: 'Filter' }));
        const picture = screen.getByRole('img', { name: /^Filter response/u });
        picture.getBoundingClientRect = () => new DOMRect(0, 0, 500, 200);
        fireEvent.pointerDown(picture, { clientX: 250, clientY: 100, pointerId: 1 });
        fireEvent.pointerMove(picture, { clientX: 300, clientY: 80, pointerId: 1 });
        return picture;
    }

    async function expectValues(cutoff: number, resonance: number): Promise<void> {
        await waitFor(() => {
            expect(projectValues()?.filterCutoff).toBe(cutoff);
            expect(projectValues()?.filterResonance).toBe(resonance);
            expect(getFermenterState(DEVICE).patch).toMatchObject({
                filterCutoff: cutoff,
                filterResonance: resonance,
            });
        });
    }

    it('writes cutoff and resonance to the project without an undo entry', async () => {
        const historyDepth = undoStore.value?.past.length ?? 0;
        const picture = startDrag();
        await expectValues(1995, 3);

        fireEvent.pointerUp(picture, { clientX: 300, clientY: 80, pointerId: 1 });

        await expectValues(1995, 3);
        expect(undoStore.value?.past.length ?? 0).toBe(historyDepth);
    });

    /** Puts a device of another making under the same id, holding its own filter values. */
    function replaceDevice(parameterValues: Record<string, number>): void {
        const raw = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root')?.tracks.tracks[0]?.devices[0];
        if (!raw) {
            throw new Error('Expected the device in the project');
        }
        const replacement = { ...structuredClone(raw), parameterValues };
        mutateCrdtDoc<{ tracks: { tracks: Track[] } }>({
            id: 'root',
            changeFn: (doc) => {
                const track = doc.tracks.tracks[0];
                if (!track) {
                    throw new Error('Expected the track in the project');
                }
                track.devices[0] = replacement;
            },
        });
        trackStore.hydrate();
    }

    it('writes nothing into a device that took the dragged one’s id', async () => {
        const picture = startDrag();
        await expectValues(1995, 3);
        const owner = readFermenterPatchOwner(DEVICE);
        expect(owner).not.toBeNull();

        // Every write the panel accepts is queued here, whatever it writes and whenever it lands.
        const queued = vi.spyOn(fermenterPatchBatcher, 'schedule');
        onTestFinished(() => queued.mockRestore());

        act(() => replaceDevice({ filterCutoff: 300, filterResonance: 2 }));
        expect(readFermenterPatchOwner(DEVICE)).not.toBe(owner);
        await expectValues(300, 2);

        const shown = screen.getByRole('img', { name: /^Filter response/u });
        for (const target of [picture, shown]) {
            fireEvent.pointerMove(target, { clientX: 400, clientY: 40, pointerId: 1 });
            fireEvent.pointerUp(target, { clientX: 400, clientY: 40, pointerId: 1 });
        }
        fireEvent.keyDown(window, { key: 'Escape' });

        expect(queued).not.toHaveBeenCalled();
        expect(getFermenterState(DEVICE).patch).toMatchObject({ filterCutoff: 300, filterResonance: 2 });
        expect(isDragGestureActive()).toBe(false);
    });

    it('leaves what a drag sent when the tab is left, and stops watching Escape', async () => {
        startDrag();
        await expectValues(1995, 3);

        fireEvent.click(screen.getByRole('tab', { name: 'Envelopes' }));
        fireEvent.keyDown(window, { key: 'Escape' });

        expect(isDragGestureActive()).toBe(false);
        expect(getFermenterState(DEVICE).patch).toMatchObject({ filterCutoff: 1995, filterResonance: 3 });
    });

    it.each([
        ['Escape', () => fireEvent.keyDown(window, { key: 'Escape' })],
        ['a cancelled pointer', (picture: HTMLElement) => fireEvent.pointerCancel(picture, { pointerId: 1 })],
    ])('leaves a value changed elsewhere since the drag wrote it, on %s', async (_how, end) => {
        const picture = startDrag();
        await expectValues(1995, 3);
        act(() => setFermenterParamWithAudio(DEVICE, 'filterResonance', 7));
        await expectValues(1995, 7);

        end(picture);

        await expectValues(1000, 7);
    });

    it('puts both back on an Escape that comes before the last move is rendered', async () => {
        const picture = startDrag();
        await expectValues(1995, 3);

        act(() => {
            fireEvent.pointerMove(picture, { clientX: 350, clientY: 60, pointerId: 1 });
            fireEvent.keyDown(window, { key: 'Escape' });
        });

        await expectValues(1000, 1);
    });

    it('puts both back on Escape, still without an undo entry', async () => {
        const historyDepth = undoStore.value?.past.length ?? 0;
        startDrag();
        await expectValues(1995, 3);

        fireEvent.keyDown(window, { key: 'Escape' });

        await expectValues(1000, 1);
        expect(undoStore.value?.past.length ?? 0).toBe(historyDepth);
    });
});
