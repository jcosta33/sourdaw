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
import { clearUndoHistory, redo, undo } from '#/modules/Command/useCases';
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
import { fermenterStore, getFermenterState, loadFermenterPatch } from '../../../stores/fermenterStore';
import { beginFermenterMorphGesture } from '../../../useCases/beginFermenterMorphGesture';
import { fermenterDependenciesHolder, setFermenterDependencies } from '../../../useCases/fermenterDependencies';
import { fermenterPatchBatcher } from '../../../useCases/fermenterParamBridge/fermenterParamBatcher';
import { loadFermenterPatchWithAudio } from '../../../useCases/fermenterParamBridge/loadFermenterPatchWithAudio';
import { mapFermenterPatchToDspPatch } from '../../../useCases/fermenterParamBridge/mapFermenterPatchToDspPatch';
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
    const sendToEngine = vi.fn<(trackId: string, deviceId: string, patch: Record<string, unknown>) => void>();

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
        sendToEngine.mockClear();
        setFermenterDependencies({
            clampDeviceParameterValue,
            persistDevicePatch,
            resolveEligibleDeviceWriteTarget,
            updateDeviceParam: vi.fn(),
            updateDevicePatch: sendToEngine,
            getAllTracks: () => trackStore.value?.tracks ?? [],
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        vi.useRealTimers();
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

    /** The pad's live region, and every change to it from now on. */
    function watchSpeech(pad: HTMLElement) {
        const live = pad.querySelector('[aria-live="polite"]');
        if (!live) {
            throw new Error('Expected the pad’s live region');
        }
        const delivered: MutationRecord[] = [];
        const observer = new MutationObserver((records) => delivered.push(...records));
        observer.observe(live, { characterData: true, childList: true, subtree: true });
        const changes = () => {
            delivered.push(...observer.takeRecords());
            return delivered;
        };
        return { live, changes };
    }

    /** What the browser may still send a pad whose drag has already ended. */
    function laterPointerEnds(pad: HTMLElement) {
        fireEvent.pointerUp(pad, { clientX: 0, clientY: 200, pointerId: 1 });
        fireEvent.lostPointerCapture(pad, { pointerId: 1 });
    }

    it.each(PAGE_LEAVES)('says a moved drag’s shares once when $leaving', async ({ leave }) => {
        const schedule = vi.spyOn(fermenterPatchBatcher, 'schedule');
        const { pad } = await dragToCorner();
        const reached = cloneFermenterPatch(getFermenterState(DEVICE).patch);
        const names = Array.from(pad.querySelectorAll('[data-scene-corner]')).map(
            (corner) => corner.getAttribute('data-scene-corner') ?? ''
        );
        const [topLeft = '', topRight = '', bottomLeft = '', bottomRight = ''] = names;
        const shares = `${topLeft} 0%, ${topRight} 100%, ${bottomLeft} 0%, ${bottomRight} 0%`;
        const readable = document.getElementById(pad.getAttribute('aria-describedby') ?? '');
        const { live, changes } = watchSpeech(pad);
        vi.useFakeTimers();

        leave();

        expect(live.textContent).toBe(shares);
        expect(changes()).toHaveLength(1);

        laterPointerEnds(pad);
        act(() => {
            vi.advanceTimersByTime(999);
        });
        expect(changes()).toHaveLength(1);
        act(() => {
            vi.advanceTimersByTime(1);
        });
        laterPointerEnds(pad);

        expect(changes()).toHaveLength(2);
        expect(live.textContent).toBe('');
        expect(readable?.textContent).toBe(`From the top left, the corners are ${shares}.`);
        // The one sample the drag took is the one write.
        expect(schedule).toHaveBeenCalledTimes(1);
        expect(holdersOf(reached)).toEqual(BOTH);
    });

    it.each(PAGE_LEAVES)('says and writes nothing for a drag that moved nothing when $leaving', ({ leave }) => {
        const schedule = vi.spyOn(fermenterPatchBatcher, 'schedule');
        const pad = openPad();
        const { live, changes } = watchSpeech(pad);
        // A press on the resting dot takes hold of it where it stands.
        fireEvent.pointerDown(pad, { clientX: 250, clientY: 100, pointerId: 1 });
        expect(isDragGestureActive()).toBe(true);

        leave();
        expect(isDragGestureActive()).toBe(false);
        laterPointerEnds(pad);

        expect(changes()).toEqual([]);
        expect(live.textContent).toBe('');
        expect(schedule).not.toHaveBeenCalled();
        expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toBeUndefined();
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

    /** What the pad shows and says of whether its place is in the sound. */
    function claim() {
        const pad = screen.getByRole('group', { name: 'Scene morph' });
        const valueText = screen.getByRole('slider', { name: 'Scene morph X' }).getAttribute('aria-valuetext');
        return {
            ring: pad.querySelector('[data-pad-puck]')?.classList.contains('border-2'),
            notApplied: valueText?.endsWith(', not applied'),
            shares: pad.querySelectorAll('[data-scene-corner] > span').length > 4,
            words: screen.queryByText('Not applied') !== null,
        };
    }
    const APPLIED = { ring: false, notApplied: false, shares: true, words: false };
    const NOT_APPLIED = { ring: true, notApplied: true, shares: false, words: true };

    const spokenByPad = () =>
        screen.getByRole('group', { name: 'Scene morph' }).querySelector('[aria-live="polite"]')?.textContent;

    /** Releases a drag at the top right corner. */
    async function morphToCorner() {
        const { pad } = await dragToCorner();
        fireEvent.pointerUp(pad, { clientX: 500, clientY: 0, pointerId: 1 });
        expect(claim()).toEqual(APPLIED);
        return pad;
    }

    async function loadNextPreset(): Promise<void> {
        const morphed = projectPatch().name;
        fireEvent.click(screen.getByRole('button', { name: 'Next preset' }));
        await waitFor(() => expect(projectPatch().name).not.toBe(morphed));
    }

    it('calls its place not applied once a preset is loaded, and keeps the place', async () => {
        const pad = await morphToCorner();
        expect(spokenByPad()).toContain('100%');
        const dot = () => pad.querySelector<HTMLElement>('[data-pad-puck]')?.style;

        await loadNextPreset();

        expect(claim()).toEqual(NOT_APPLIED);
        expect(spokenByPad()).toBe('');
        expect(pad.getAttribute('aria-describedby')).not.toBeNull();
        const readable = document.getElementById(pad.getAttribute('aria-describedby') ?? '');
        expect(readable?.textContent).not.toContain('%');
        expect(readable?.textContent).toContain('not applied');
        expect(readable).toHaveClass('sr-only');
        expect([dot()?.left, dot()?.top]).toEqual(['100%', '0%']);
    });

    it('calls its place not applied once a knob changes one parameter', async () => {
        await morphToCorner();

        await changeElsewhere('reverbMix', 0.9);

        expect(claim()).toEqual(NOT_APPLIED);
    });

    it('is applied again when Undo brings its sound back, and not after Redo', async () => {
        await morphToCorner();
        await loadNextPreset();
        expect(claim()).toEqual(NOT_APPLIED);

        await act(() => undo());
        await waitFor(() => expect(claim()).toEqual(APPLIED));

        await act(() => redo());
        await waitFor(() => expect(claim()).toEqual(NOT_APPLIED));
    });

    it.each([
        ['the patch is only renamed', { name: 'Kept' }],
        ['only the layer being edited changes', { activeLayer: 1 }],
    ])('stays applied when %s', async (_when, change) => {
        await morphToCorner();

        act(() => {
            loadFermenterPatchWithAudio(DEVICE, { ...getFermenterState(DEVICE).patch, ...change });
        });
        await waitFor(() => expect(projectPatch()).toMatchObject(change));

        expect(claim()).toEqual(APPLIED);
    });

    it('stays applied through a drag while the panel holds an older sound, until the release', async () => {
        const { pad, held } = await dragToCorner();

        act(() => loadFermenterPatch(DEVICE, held));
        expect(claim()).toEqual(APPLIED);

        fireEvent.pointerUp(pad, { clientX: 500, clientY: 0, pointerId: 1 });
        expect(claim()).toEqual(NOT_APPLIED);
    });

    it.each([
        ['applied', APPLIED, async () => undefined],
        ['not applied', NOT_APPLIED, () => changeElsewhere('reverbMix', 0.9)],
    ])('goes back to a place that was %s on Escape', async (_state, expected, after) => {
        const pad = await morphToCorner();
        await after();
        expect(claim()).toEqual(expected);

        fireEvent.pointerDown(pad, { clientX: 100, clientY: 100, pointerId: 2 });
        expect(claim()).toEqual(APPLIED);
        fireEvent.keyDown(window, { key: 'Escape' });

        await waitFor(() => expect(claim()).toEqual(expected));
    });

    it('writes nothing for a press on the ring, and applies an arrow key from it', async () => {
        const pad = await morphToCorner();
        await changeElsewhere('reverbMix', 0.9);
        const schedule = vi.spyOn(fermenterPatchBatcher, 'schedule');

        fireEvent.pointerDown(pad, { clientX: 500, clientY: 0, pointerId: 2 });
        fireEvent.pointerUp(pad, { clientX: 500, clientY: 0, pointerId: 2 });
        expect(schedule).not.toHaveBeenCalled();
        expect(claim()).toEqual(NOT_APPLIED);

        fireEvent.keyDown(screen.getByRole('slider', { name: 'Scene morph X' }), { key: 'ArrowLeft' });
        expect(claim()).toEqual(APPLIED);
    });

    /** Puts a second track after the Fermenter's, then gives a move of the device's row behind it. */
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

    const movedPatch = () => {
        const device = trackStore.value?.tracks.flatMap((track) => track.devices).find((each) => each.id === DEVICE);
        if (!device) {
            throw new Error('Expected the moved device');
        }
        return readFermenterPatchFromProjectDevice(device);
    };

    /** Lets the frames that carry queued writes run. */
    const passFrames = () =>
        act(async () => {
            await new Promise(requestAnimationFrame);
            await new Promise(requestAnimationFrame);
        });

    it('ends a drag whose track is moved before its sample lands, at the values of the press', async () => {
        const moveRow = addSecondTrack();
        const pad = openPad();
        const held = cloneFermenterPatch(getFermenterState(DEVICE).patch);
        fireEvent.pointerDown(pad, { clientX: 500, clientY: 0, pointerId: 1 });
        expect(getFermenterState(DEVICE).patch.name).toBe('Transform');

        act(moveRow);
        expect(isDragGestureActive()).toBe(false);
        fireEvent.pointerMove(pad, { clientX: 0, clientY: 200, pointerId: 1 });
        await passFrames();

        expect(fermenterPatchesEqual(movedPatch(), held)).toBe(true);
        expect(fermenterPatchesEqual(getFermenterState(DEVICE).patch, held)).toBe(true);
        expect(sendToEngine.mock.lastCall?.[2]).toEqual(mapFermenterPatchToDspPatch({ patch: movedPatch() }));
    });

    it.each([
        [
            'its track is moved and frozen',
            async () => {
                addSecondTrack()();
                const tracks = trackStore.value!;
                trackStore.set({ ...tracks, tracks: tracks.tracks.map((track) => ({ ...track, frozen: true })) });
                flushAutomergeStorageWrites();
            },
        ],
        [
            'a project is being loaded',
            async () => {
                const transition = runProjectLoadTransaction();
                expect(await transition.prepare()).toBe(true);
                expect(transition.activate()).toBe(true);
            },
        ],
        [
            'the document takes another project’s id',
            async () => {
                mutateCrdtDoc<{ projectMeta?: Record<string, unknown> }>({
                    id: 'root',
                    changeFn: (doc) => {
                        doc.projectMeta = { projectId: crypto.randomUUID() };
                    },
                });
            },
        ],
    ])('sends nothing when a drag is called off after %s', async (_when, change) => {
        openPad();
        const morph = beginFermenterMorphGesture(DEVICE);
        morph.apply({ ...cloneFermenterPatch(getFermenterState(DEVICE).patch), filterCutoff: 4321 });
        await act(change);
        sendToEngine.mockClear();

        morph.revert();

        expect(sendToEngine).not.toHaveBeenCalled();
    });

    it('ends a drag whose track is moved after its sample lands, with the engine at the project’s patch', async () => {
        const moveRow = addSecondTrack();
        const { pad } = await dragToCorner();
        const reached = cloneFermenterPatch(getFermenterState(DEVICE).patch);

        act(moveRow);
        expect(isDragGestureActive()).toBe(false);
        fireEvent.pointerMove(pad, { clientX: 0, clientY: 200, pointerId: 1 });
        fireEvent.keyDown(window, { key: 'Escape' });
        await passFrames();

        // What had landed stays: the drag belongs to the row it was pressed on.
        expect(fermenterPatchesEqual(movedPatch(), reached)).toBe(true);
        expect(fermenterPatchesEqual(getFermenterState(DEVICE).patch, reached)).toBe(true);
        expect(sendToEngine.mock.lastCall?.[2]).toEqual(mapFermenterPatchToDspPatch({ patch: movedPatch() }));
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

    it('refuses a morph before any successful apply when its target is frozen', async () => {
        openPad();
        const heldPanel = cloneFermenterPatch(getFermenterState(DEVICE).patch);
        const heldProject = cloneFermenterPatch(projectPatch());
        const morph = beginFermenterMorphGesture(DEVICE);
        const tracks = trackStore.value!;
        trackStore.set({ ...tracks, tracks: tracks.tracks.map((track) => ({ ...track, frozen: true })) });
        flushAutomergeStorageWrites();
        sendToEngine.mockClear();

        expect(morph.apply({ ...cloneFermenterPatch(heldPanel), name: 'Transform', filterCutoff: 4321 })).toBe(false);
        await passFrames();

        expect(getFermenterState(DEVICE).patch).toEqual(heldPanel);
        expect(projectPatch()).toEqual(heldProject);
        expect(sendToEngine).not.toHaveBeenCalled();
    });

    it('keeps an accepted morph and refuses a later apply when its target becomes frozen', async () => {
        openPad();
        const morph = beginFermenterMorphGesture(DEVICE);
        const accepted = {
            ...cloneFermenterPatch(getFermenterState(DEVICE).patch),
            name: 'Transform',
            filterCutoff: 4321,
        };
        expect(morph.apply(accepted)).toBe(true);
        await waitFor(() => expect(projectPatch().filterCutoff).toBe(4321));
        const appliedPanel = cloneFermenterPatch(getFermenterState(DEVICE).patch);
        const appliedProject = cloneFermenterPatch(projectPatch());
        const tracks = trackStore.value!;
        trackStore.set({ ...tracks, tracks: tracks.tracks.map((track) => ({ ...track, frozen: true })) });
        flushAutomergeStorageWrites();
        sendToEngine.mockClear();

        expect(morph.apply({ ...cloneFermenterPatch(appliedPanel), filterCutoff: 7654 })).toBe(false);
        await passFrames();

        expect(getFermenterState(DEVICE).patch).toEqual(appliedPanel);
        expect(projectPatch()).toEqual(appliedProject);
        expect(sendToEngine).not.toHaveBeenCalled();
    });

    it('does not move or claim its place when a frozen target refuses the write', () => {
        const pad = openPad();
        const heldPanel = cloneFermenterPatch(getFermenterState(DEVICE).patch);
        const heldProject = cloneFermenterPatch(projectPatch());
        const history = undoStore.value?.past.length ?? 0;
        const tracks = trackStore.value!;
        trackStore.set({ ...tracks, tracks: tracks.tracks.map((track) => ({ ...track, frozen: true })) });
        flushAutomergeStorageWrites();
        sendToEngine.mockClear();

        fireEvent.pointerDown(pad, { clientX: 400, clientY: 20, pointerId: 1 });

        expect(claim()).toEqual(NOT_APPLIED);
        expect(getFermenterState(DEVICE).patch).toEqual(heldPanel);
        expect(projectPatch()).toEqual(heldProject);
        expect(undoStore.value?.past.length ?? 0).toBe(history);
        expect(sendToEngine).not.toHaveBeenCalled();
    });
});
