/**
 * A drag on the envelope picture through the panel: it writes what the knobs write, like them adds nothing to
 * the undo history, and ends when the tab is left or another device takes the dragged one's place.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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

import { fermenterStore, getFermenterState } from '../../../stores/fermenterStore';
import { fermenterDependenciesHolder, setFermenterDependencies } from '../../../useCases/fermenterDependencies';
import { fermenterPatchBatcher } from '../../../useCases/fermenterParamBridge/fermenterParamBatcher';
import { setFermenterParamWithAudio } from '../../../useCases/fermenterParamBridge/setFermenterParamWithAudio';
import { getFermenterHandlers } from '../../../useCases/getFermenterHandlers';
import { readFermenterPatchOwner } from '../../../useCases/readFermenterPatchOwner';
import { FermenterPanel } from '../FermenterPanel';

const DEVICE = 'fermenter-envelope-drag';

const projectValues = () => trackStore.value?.tracks[0]?.devices[0]?.parameterValues;

// The default amp envelope's decay handle on a 500 by 200 picture, and a move a tenth of its sweep to the
// right and a tenth of the level up.
const PRESS = { clientX: 131, clientY: 74, pointerId: 1 };
const MOVE = { clientX: 144.328, clientY: 58.8, pointerId: 1 };
const DRAGGED = { ampDecay: 0.469, ampSustain: 0.8 };

describe('Fermenter envelope picture drag', () => {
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
        resetCrdtProjectAuthority('Fermenter envelope drag');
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
                            parameterValues: { ampDecay: 0.2 },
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

    function startDrag(): HTMLElement {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        render(
            <QueryClientProvider client={client}>
                <FermenterPanel deviceId={DEVICE} />
            </QueryClientProvider>
        );
        fireEvent.click(screen.getByRole('tab', { name: 'Envelopes' }));
        const picture = screen.getByRole('img', { name: /^Envelopes,/u });
        picture.getBoundingClientRect = () => new DOMRect(0, 0, 500, 200);
        fireEvent.pointerDown(picture, PRESS);
        fireEvent.pointerMove(picture, MOVE);
        return picture;
    }

    async function expectValues({ ampDecay, ampSustain }: typeof DRAGGED): Promise<void> {
        await waitFor(() => {
            expect(projectValues()?.ampDecay).toBe(ampDecay);
            expect(projectValues()?.ampSustain).toBe(ampSustain);
            expect(getFermenterState(DEVICE).patch).toMatchObject({ ampDecay, ampSustain });
        });
    }

    it('writes decay and sustain to the project without an undo entry', async () => {
        const historyDepth = undoStore.value?.past.length ?? 0;
        const picture = startDrag();
        await expectValues(DRAGGED);

        fireEvent.pointerUp(picture, MOVE);

        await expectValues(DRAGGED);
        expect(undoStore.value?.past.length ?? 0).toBe(historyDepth);
    });

    /** Puts a device of another making under the same id, holding its own envelope values. */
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
        await expectValues(DRAGGED);
        const owner = readFermenterPatchOwner(DEVICE);
        expect(owner).not.toBeNull();

        const other = { ampDecay: 1, ampSustain: 0.3 };
        act(() => replaceDevice(other));
        expect(readFermenterPatchOwner(DEVICE)).not.toBe(owner);
        await expectValues(other);

        const shown = screen.getByRole('img', { name: /^Envelopes,/u });
        const further = { clientX: 300, clientY: 40, pointerId: 1 };
        for (const target of [picture, shown]) {
            fireEvent.pointerMove(target, further);
            fireEvent.pointerUp(target, further);
        }
        fireEvent.keyDown(window, { key: 'Escape' });

        // A write reaches the panel's store at once, ahead of the frame that commits it.
        expect(getFermenterState(DEVICE).patch).toMatchObject(other);
        expect(isDragGestureActive()).toBe(false);
    });

    const fermenterValues = () =>
        trackStore.value?.tracks.flatMap((track) => track.devices).find((device) => device.id === DEVICE)
            ?.parameterValues;

    /** Adds a track under the device's, and gives a move of the device's row to the other end of the list. */
    function addSecondTrack(): () => void {
        const tracks = trackStore.value;
        if (!tracks) {
            throw new Error('Expected tracks');
        }
        trackStore.set({ ...tracks, tracks: [...tracks.tracks, createTrack({ id: 'b', name: 'B', kind: 'midi' })] });
        flushAutomergeStorageWrites();

        return () => {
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
        };
    }

    /** Moves the held drag on to a new place, and waits for the longer decay the project takes from it. */
    async function dragOn(picture: HTMLElement, clientX: number, from: number): Promise<number> {
        fireEvent.pointerMove(picture, { clientX, clientY: 58.8, pointerId: 1 });
        const { ampDecay } = getFermenterState(DEVICE).patch;
        expect(ampDecay).toBeGreaterThan(from);
        await waitFor(() => expect(fermenterValues()?.ampDecay).toBe(ampDecay));
        return ampDecay;
    }

    it('goes on writing after its track is moved and moved back, without an undo entry', async () => {
        const moveRow = addSecondTrack();
        const historyDepth = undoStore.value?.past.length ?? 0;
        const picture = startDrag();
        await expectValues(DRAGGED);

        act(moveRow);
        const moved = await dragOn(picture, 160, DRAGGED.ampDecay);
        act(moveRow);
        await dragOn(picture, 175, moved);
        fireEvent.pointerUp(picture, { clientX: 175, clientY: 58.8, pointerId: 1 });

        expect(undoStore.value?.past.length ?? 0).toBe(historyDepth);
    });

    it('puts both press values back on Escape after the track is moved', async () => {
        const moveRow = addSecondTrack();
        startDrag();
        await expectValues(DRAGGED);

        act(moveRow);
        fireEvent.keyDown(window, { key: 'Escape' });

        await waitFor(() => expect(fermenterValues()).toMatchObject({ ampDecay: 0.2, ampSustain: 0.7 }));
        expect(getFermenterState(DEVICE).patch).toMatchObject({ ampDecay: 0.2, ampSustain: 0.7 });
    });

    it('keeps writing the envelope that was pressed when the other one is chosen mid-drag', async () => {
        const picture = startDrag();
        await expectValues(DRAGGED);
        const { filterDecay, filterSustain } = getFermenterState(DEVICE).patch;
        const choice = screen.getByRole('group', { name: 'Envelope to edit' });

        fireEvent.click(within(choice).getByRole('button', { name: 'Filter' }));
        await dragOn(picture, 160, DRAGGED.ampDecay);

        expect(getFermenterState(DEVICE).patch).toMatchObject({ filterDecay, filterSustain });
    });

    it('leaves what a drag sent when the tab is left, and stops watching Escape', async () => {
        startDrag();
        await expectValues(DRAGGED);

        fireEvent.click(screen.getByRole('tab', { name: 'Filter' }));
        fireEvent.keyDown(window, { key: 'Escape' });

        expect(isDragGestureActive()).toBe(false);
        expect(getFermenterState(DEVICE).patch).toMatchObject(DRAGGED);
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
        const picture = startDrag();
        await expectValues(DRAGGED);

        leave();
        expect(isDragGestureActive()).toBe(false);

        // The pointer is heard from again, somewhere else.
        const further = { clientX: 300, clientY: 40, pointerId: 1 };
        fireEvent.pointerMove(picture, further);
        fireEvent.pointerUp(picture, further);
        fireEvent.lostPointerCapture(picture, further);

        // A write reaches the panel's store at once, ahead of the frame that commits it.
        expect(getFermenterState(DEVICE).patch).toMatchObject(DRAGGED);
        await expectValues(DRAGGED);
    });

    it('goes on with the drag while the page stays shown', async () => {
        startDrag();
        await expectValues(DRAGGED);

        vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
        fireEvent(document, new Event('visibilitychange'));

        expect(isDragGestureActive()).toBe(true);
    });

    it.each([
        ['Escape', () => fireEvent.keyDown(window, { key: 'Escape' })],
        ['a cancelled pointer', (picture: HTMLElement) => fireEvent.pointerCancel(picture, { pointerId: 1 })],
    ])('leaves a value changed elsewhere since the drag wrote it, on %s', async (_how, end) => {
        const picture = startDrag();
        await expectValues(DRAGGED);
        act(() => setFermenterParamWithAudio(DEVICE, 'ampSustain', 0.1));
        await expectValues({ ...DRAGGED, ampSustain: 0.1 });

        end(picture);

        expect(isDragGestureActive()).toBe(false);
        await expectValues({ ampDecay: 0.2, ampSustain: 0.1 });
    });

    it('puts both back on an Escape that comes before the last move is rendered', async () => {
        const historyDepth = undoStore.value?.past.length ?? 0;
        const picture = startDrag();
        await expectValues(DRAGGED);

        act(() => {
            fireEvent.pointerMove(picture, { clientX: 300, clientY: 40, pointerId: 1 });
            fireEvent.keyDown(window, { key: 'Escape' });
        });

        await expectValues({ ampDecay: 0.2, ampSustain: 0.7 });
        expect(undoStore.value?.past.length ?? 0).toBe(historyDepth);
    });

    it('puts both back on Escape, still without an undo entry', async () => {
        const historyDepth = undoStore.value?.past.length ?? 0;
        startDrag();
        await expectValues(DRAGGED);

        fireEvent.keyDown(window, { key: 'Escape' });

        await expectValues({ ampDecay: 0.2, ampSustain: 0.7 });
        expect(undoStore.value?.past.length ?? 0).toBe(historyDepth);
    });
});
