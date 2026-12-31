import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { LONG_PRESS_MS } from '#/components/daw/useLongPress';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import { useGlobalKeyboardShortcuts } from '#/modules/CommandInterface/presentations/views';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { adjustmentLayerStore } from '../../../stores/adjustmentLayer';
import { clipSelectionStore, defaultClipSelectionState } from '../../../stores/clipSelectionStore';
import { defaultTrackState, trackStore } from '../../../stores/trackStore';
import { setArrangementEventBus } from '../../../useCases/arrangementEventBus';
import { setTrackStoreState } from '../../../useCases/setTrackStoreState';
import { cancelActiveTimelineGesture } from '../../../useCases/timelineInteractions/cancelActiveTimelineGesture';
import { AdjustmentLayerStrip } from '../AdjustmentLayerStrip';

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

const Host = () => {
    useGlobalKeyboardShortcuts();
    return <AdjustmentLayerStrip pixelsPerBeat={10} scrollX={0} />;
};

type RegionSeed = { startBeat: number; endBeat: number };

function seedRegion({ startBeat, endBeat }: RegionSeed = { startBeat: 4, endBeat: 12 }): void {
    adjustmentLayerStore.set({
        layers: [
            {
                id: 'l1',
                name: 'EQ',
                effectType: 'eq',
                parameters: [],
                affectedTrackIds: [],
                insertionIndex: 0,
                enabled: true,
                mix: 1,
                color: '#ff0000',
                regions: [{ id: 'r1', startBeat, endBeat, blend: 1, fadeInBeats: 1, fadeOutBeats: 1 }],
            },
        ],
    });
    flushAutomergeStorageWrites();
}

const regions = () =>
    adjustmentLayerStore.value?.layers[0]?.regions.map(({ startBeat, endBeat, fadeInBeats, fadeOutBeats }) => [
        startBeat,
        endBeat,
        fadeInBeats,
        fadeOutBeats,
    ]);
const undoSteps = () => undoHistoryStore.value?.past.length;
const redoSteps = () => undoHistoryStore.value?.future.length;

const handles = {
    body: () => screen.getAllByRole('button', { name: /^Adjustment region/ })[0]!,
    'start grip': () => screen.getAllByRole('separator', { name: 'Region start' })[0]!,
    'end grip': () => screen.getAllByRole('separator', { name: 'Region end' })[0]!,
    'fade in': () => screen.getAllByRole('slider', { name: 'Fade in' })[0]!,
    'fade out': () => screen.getAllByRole('slider', { name: 'Fade out' })[0]!,
};
const HANDLE_NAMES = ['body', 'start grip', 'end grip', 'fade in', 'fade out'] as const;

async function movePointer(clientX: number): Promise<void> {
    await act(async () => {
        fireEvent.mouseMove(window, { clientX });
    });
}

async function release(): Promise<void> {
    await act(async () => {
        fireEvent.mouseUp(window);
    });
}

async function press(target: Element, key: string): Promise<void> {
    await act(async () => {
        fireEvent.keyDown(target, { key, code: key });
    });
}

describe('layer region gestures against the real action path', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        Container.clear();
        setNotificationEventBus(createEventBus<NotificationEvents>());
        setArrangementEventBus(createEventBus<Record<string, never>>());
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('layer region gesture integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' as const }),
            clear: () => undefined,
        });
        projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: true });
        seedRegion();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        adjustmentLayerStore.set({ layers: [] });
        projectStore.set(structuredClone(defaultProjectStoreState));
        Container.clear();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('writes one step for a drag that ends somewhere else', async () => {
        render(<Host />);

        fireEvent.mouseDown(handles.body(), { button: 0, clientX: 50 });
        await movePointer(70);
        await release();

        expect(regions()).toEqual([[6, 14, 1, 1]]);
        expect(undoSteps()).toBe(1);
    });

    it('brings a removed layer back on undo in its place, with its regions and settings', async () => {
        adjustmentLayerStore.set({
            layers: ['First', 'Middle', 'Last'].map((name, index) => ({
                id: name.toLowerCase(),
                name,
                effectType: 'eq',
                parameters: [{ name: 'Low Gain', value: index + 1, min: -12, max: 12, unit: 'dB' }],
                affectedTrackIds: [`track-${String(index)}`],
                insertionIndex: index,
                enabled: index !== 1,
                mix: 0.25 * (index + 1),
                color: '#ff0000',
                regions: [
                    { id: `r-${name}`, startBeat: index, endBeat: 8, blend: 0.5, fadeInBeats: 1, fadeOutBeats: 2 },
                ],
            })),
        });
        flushAutomergeStorageWrites();
        const before = structuredClone(adjustmentLayerStore.value?.layers);
        render(<Host />);

        await act(async () => {
            fireEvent.click(screen.getAllByRole('button', { name: 'Remove layer' })[1]!);
        });
        await expect.poll(() => adjustmentLayerStore.value?.layers.map(({ id }) => id)).toEqual(['first', 'last']);
        await act(async () => {
            await undo();
        });

        await expect.poll(() => adjustmentLayerStore.value?.layers).toEqual(before);
    });

    it.each(HANDLE_NAMES)('drops the drag a pen press armed on the %s once the hold opens the menu', async (name) => {
        render(<Host />);
        const target = handles[name]();

        vi.useFakeTimers();
        // A pen sends pointerdown and its compatibility mousedown together.
        fireEvent.pointerDown(target, { pointerType: 'pen', pointerId: 7, clientX: 50, clientY: 5, button: 0 });
        fireEvent.mouseDown(target, { clientX: 50, clientY: 5, button: 0 });
        act(() => {
            vi.advanceTimersByTime(LONG_PRESS_MS);
        });
        vi.useRealTimers();
        expect(screen.getByRole('menu')).toBeInTheDocument();
        await movePointer(55);
        await release();

        expect(regions()).toEqual([[4, 12, 1, 1]]);
        expect(undoSteps()).toBe(0);
    });

    describe.each([
        { way: 'Escape', cancel: () => fireEvent.keyDown(document.body, { key: 'Escape', code: 'Escape' }) },
        { way: 'a window blur', cancel: () => window.dispatchEvent(new Event('blur')) },
        {
            way: 'a hidden page',
            cancel: () => {
                vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
                document.dispatchEvent(new Event('visibilitychange'));
            },
        },
    ])('cancelled by $way', ({ cancel }) => {
        it.each(HANDLE_NAMES)('drops the drag of the %s without a write', async (name) => {
            render(<Host />);
            const rangeBefore = handles.body().getAttribute('aria-label');
            const fadeInBefore = handles['fade in']().getAttribute('aria-valuenow');
            const fadeOutBefore = handles['fade out']().getAttribute('aria-valuenow');

            fireEvent.mouseDown(handles[name](), { button: 0, clientX: 100 });
            await movePointer(105);
            act(() => {
                cancel();
            });

            expect(handles.body()).toHaveAttribute('aria-label', rangeBefore);
            expect(handles['fade in']()).toHaveAttribute('aria-valuenow', fadeInBefore);
            expect(handles['fade out']()).toHaveAttribute('aria-valuenow', fadeOutBefore);
            await movePointer(140);
            await release();
            expect(regions()).toEqual([[4, 12, 1, 1]]);
            expect(undoSteps()).toBe(0);
        });
    });

    describe('with the focus in a textarea, which the global shortcuts leave alone', () => {
        const renderWithNotes = () => {
            const heard = vi.fn();
            render(
                <>
                    <Host />
                    <textarea aria-label="Notes" onKeyDown={(event) => heard(event.key)} />
                </>
            );
            const notes = screen.getByRole('textbox', { name: 'Notes' });
            act(() => notes.focus());
            return { notes, heard };
        };

        it('drops the drag on Escape without a write, and the textarea hears nothing', async () => {
            const { notes, heard } = renderWithNotes();
            fireEvent.mouseDown(handles.body(), { button: 0, clientX: 50 });
            await movePointer(70);

            const isUnclaimed = fireEvent.keyDown(notes, { key: 'Escape', code: 'Escape' });
            await release();

            expect(isUnclaimed).toBe(false);
            expect(heard).not.toHaveBeenCalled();
            expect(regions()).toEqual([[4, 12, 1, 1]]);
            expect(undoSteps()).toBe(0);
        });

        it('leaves Escape to the textarea once the drag has ended', async () => {
            const { notes, heard } = renderWithNotes();
            fireEvent.mouseDown(handles.body(), { button: 0, clientX: 50 });
            await movePointer(70);
            await release();

            const isUnclaimed = fireEvent.keyDown(notes, { key: 'Escape', code: 'Escape' });

            expect(isUnclaimed).toBe(true);
            expect(heard).toHaveBeenCalledExactlyOnceWith('Escape');
        });

        it('leaves an Escape that ends an IME composition alone, and the drag runs on', async () => {
            const { notes, heard } = renderWithNotes();
            fireEvent.mouseDown(handles.body(), { button: 0, clientX: 50 });
            await movePointer(70);

            fireEvent.keyDown(notes, { key: 'Escape', code: 'Escape', isComposing: true });
            await release();

            expect(heard).toHaveBeenCalledExactlyOnceWith('Escape');
            expect(regions()).toEqual([[6, 14, 1, 1]]);
        });
    });

    it('claims Escape only while a drag runs', async () => {
        render(<Host />);
        expect(cancelActiveTimelineGesture()).toBe(false);

        fireEvent.mouseDown(handles.body(), { button: 0, clientX: 50 });
        act(() => {
            expect(cancelActiveTimelineGesture()).toBe(true);
        });
        expect(cancelActiveTimelineGesture()).toBe(false);

        fireEvent.mouseDown(handles['fade in'](), { button: 0, clientX: 50 });
        await release();
        expect(cancelActiveTimelineGesture()).toBe(false);
    });

    it.each(HANDLE_NAMES)('writes nothing when the %s is dragged out and back', async (name) => {
        render(<Host />);

        fireEvent.mouseDown(handles[name](), { button: 0, clientX: 50 });
        for (const clientX of [70, 60, 53, 51, 50]) {
            await movePointer(clientX);
        }
        await release();

        expect(regions()).toEqual([[4, 12, 1, 1]]);
        expect(undoSteps()).toBe(0);
    });

    it.each(['body', 'fade in'] as const)(
        'leaves redo alone when the region of a dragged %s was undone mid-drag',
        async (name) => {
            adjustmentLayerStore.set({
                layers: adjustmentLayerStore.value!.layers.map((layer) => ({ ...layer, regions: [] })),
            });
            flushAutomergeStorageWrites();
            await act(async () => {
                await executeAppAction({
                    type: 'addAdjustmentRegion',
                    payload: { layerId: 'l1', startBeat: 4, endBeat: 12, blend: 1 },
                });
            });
            render(<Host />);

            fireEvent.mouseDown(handles[name](), { button: 0, clientX: 50 });
            await movePointer(90);
            await act(async () => {
                await undo();
            });
            expect(regions()).toEqual([]);
            expect(redoSteps()).toBe(1);
            await release();

            expect(redoSteps()).toBe(1);
        }
    );

    it.each([
        { what: 'the region left at beat 0', seed: { startBeat: 0, endBeat: 8 }, name: 'body', key: 'ArrowLeft' },
        { what: 'the start left at beat 0', seed: { startBeat: 0, endBeat: 8 }, name: 'start grip', key: 'ArrowLeft' },
        {
            what: 'the start right at the shortest length',
            seed: { startBeat: 4, endBeat: 4.25 },
            name: 'start grip',
            key: 'ArrowRight',
        },
        {
            what: 'the end left at the shortest length',
            seed: { startBeat: 4, endBeat: 4.25 },
            name: 'end grip',
            key: 'ArrowLeft',
        },
    ] as const)('adds no undo step for a nudge of $what', async ({ seed, name, key }) => {
        seedRegion(seed);
        render(<Host />);

        await press(handles[name](), key);

        expect(regions()).toEqual([[seed.startBeat, seed.endBeat, 1, 1]]);
        expect(undoSteps()).toBe(0);
    });

    describe('fade slider keyboard actions against the real action path', () => {
        const seedFades = (fadeInBeats: number, fadeOutBeats: number, startBeat = 4, endBeat = 12) => {
            adjustmentLayerStore.set({
                layers: [
                    {
                        id: 'l1',
                        name: 'EQ',
                        effectType: 'eq',
                        parameters: [],
                        affectedTrackIds: [],
                        insertionIndex: 0,
                        enabled: true,
                        mix: 1,
                        color: '#ff0000',
                        regions: [{ id: 'r1', startBeat, endBeat, blend: 1, fadeInBeats, fadeOutBeats }],
                    },
                ],
            });
            flushAutomergeStorageWrites();
        };

        it.each(['fade in', 'fade out'] as const)(
            'commits one undo step per keyboard fade change on %s and reverts cleanly in one step',
            async (handleName) => {
                seedFades(1, 1, 4, 12);
                render(<Host />);
                const slider = handles[handleName]();
                const isFadeIn = handleName === 'fade in';
                const otherSlider = handles[isFadeIn ? 'fade out' : 'fade in']();
                const expectFades = (fadeIn: number, fadeOut: number) => {
                    const activeFade = isFadeIn ? fadeIn : fadeOut;
                    expect(regions()).toEqual([[4, 12, fadeIn, fadeOut]]);
                    expect(slider).toHaveAttribute('aria-valuenow', String(activeFade));
                    expect(slider).toHaveAttribute('aria-valuetext', `${activeFade.toFixed(2)} beats`);
                    expect(otherSlider).toHaveAttribute('aria-valuemax', String(8 - activeFade));
                };

                await press(slider, 'ArrowRight');
                expectFades(isFadeIn ? 1.25 : 1, isFadeIn ? 1 : 1.25);
                expect(undoSteps()).toBe(1);

                await act(async () => {
                    fireEvent.keyDown(slider, { key: 'ArrowRight', code: 'ArrowRight', shiftKey: true });
                });
                expectFades(isFadeIn ? 2.25 : 1, isFadeIn ? 1 : 2.25);
                expect(undoSteps()).toBe(2);

                await press(slider, 'ArrowLeft');
                expectFades(isFadeIn ? 2 : 1, isFadeIn ? 1 : 2);
                expect(undoSteps()).toBe(3);

                await press(slider, 'Home');
                expectFades(isFadeIn ? 0 : 1, isFadeIn ? 1 : 0);
                expect(undoSteps()).toBe(4);

                await press(slider, 'End');
                expectFades(isFadeIn ? 7 : 1, isFadeIn ? 1 : 7);
                expect(undoSteps()).toBe(5);

                await act(async () => {
                    await undo();
                });
                expectFades(isFadeIn ? 0 : 1, isFadeIn ? 1 : 0);
                expect(undoSteps()).toBe(4);
            }
        );

        it.each([
            { name: 'fade in' as const, fadeIn: 0, fadeOut: 1, key: 'ArrowLeft' },
            { name: 'fade in' as const, fadeIn: 0, fadeOut: 1, key: 'Home' },
            { name: 'fade in' as const, fadeIn: 7, fadeOut: 1, key: 'ArrowRight' },
            { name: 'fade in' as const, fadeIn: 7, fadeOut: 1, key: 'End' },
            { name: 'fade out' as const, fadeIn: 1, fadeOut: 0, key: 'ArrowLeft' },
            { name: 'fade out' as const, fadeIn: 1, fadeOut: 0, key: 'Home' },
            { name: 'fade out' as const, fadeIn: 1, fadeOut: 7, key: 'ArrowRight' },
            { name: 'fade out' as const, fadeIn: 1, fadeOut: 7, key: 'End' },
            { name: 'fade in' as const, fadeIn: 6, fadeOut: 4, key: 'ArrowRight' },
            { name: 'fade in' as const, fadeIn: 6, fadeOut: 4, key: 'ArrowUp' },
            { name: 'fade in' as const, fadeIn: 6, fadeOut: 4, key: 'End' },
        ])('adds no undo step for $key on $name at ($fadeIn, $fadeOut)', async ({ name, fadeIn, fadeOut, key }) => {
            seedFades(fadeIn, fadeOut, 4, 12);
            render(<Host />);

            await press(handles[name](), key);

            expect(regions()).toEqual([[4, 12, fadeIn, fadeOut]]);
            expect(undoSteps()).toBe(0);
        });

        it.each(['fade in', 'fade out'] as const)(
            'leaves Space unclaimed on focused %s so it bubbles to the strip host',
            async (name) => {
                const heard = vi.fn();
                render(
                    <div onKeyDown={(event) => heard(event.key, event.defaultPrevented)}>
                        <AdjustmentLayerStrip pixelsPerBeat={10} scrollX={0} />
                    </div>
                );
                const slider = handles[name]();
                act(() => slider.focus());

                let isUnclaimed = false;
                await act(async () => {
                    isUnclaimed = fireEvent.keyDown(slider, { key: ' ', code: 'Space' });
                });

                expect(isUnclaimed).toBe(true);
                expect(heard).toHaveBeenCalledExactlyOnceWith(' ', false);
                expect(regions()).toEqual([[4, 12, 1, 1]]);
                expect(undoSteps()).toBe(0);
            }
        );
    });

    describe('Delete and Backspace keys on focused adjustment layer elements', () => {
        const clipIds = () => trackStore.value?.tracks.flatMap((track) => track.clips.map((clip) => clip.id));
        const selectedClips = () => clipSelectionStore.value?.selectedClipIds;

        const nonRegionTargets = {
            row: () => screen.getByRole('row'),
            'Disable layer': () => screen.getByRole('button', { name: 'Disable layer' }),
            'Affected tracks': () => screen.getByRole('button', { name: 'Affected tracks' }),
            'Remove layer': () => screen.getByRole('button', { name: 'Remove layer' }),
            'Region start': () => screen.getAllByRole('separator', { name: 'Region start' })[0]!,
            'Region end': () => screen.getAllByRole('separator', { name: 'Region end' })[0]!,
            'Fade in': () => handles['fade in'](),
            'Fade out': () => handles['fade out'](),
        };

        const modBackspaceTargets = {
            row: nonRegionTargets.row,
            'Disable layer': nonRegionTargets['Disable layer'],
            'Region start': nonRegionTargets['Region start'],
            'Region end': nonRegionTargets['Region end'],
            'Fade in': nonRegionTargets['Fade in'],
            'Fade out': nonRegionTargets['Fade out'],
            region: () => handles.body(),
        };

        const pressKey = async (target: HTMLElement, init: KeyboardEventInit): Promise<boolean> => {
            act(() => target.focus());
            let isUnclaimed = true;
            await act(async () => {
                isUnclaimed = fireEvent.keyDown(target, init);
            });
            return isUnclaimed;
        };

        beforeEach(() => {
            setTrackStoreState({
                ...structuredClone(defaultTrackState),
                tracks: [
                    TrackDummy.create({
                        clips: [ClipDummy.create({ id: 'clip-1', startBeat: 0, endBeat: 4 })],
                    }),
                ],
                selectedTrackId: 'track-1',
            });
            clipSelectionStore.set({
                selectedClipId: 'clip-1',
                selectedClipIds: ['clip-1'],
                marqueeSelection: null,
            });
            flushAutomergeStorageWrites();
        });

        afterEach(() => {
            setTrackStoreState(structuredClone(defaultTrackState));
            clipSelectionStore.set(structuredClone(defaultClipSelectionState));
        });

        it.each(
            (
                [
                    'row',
                    'Disable layer',
                    'Affected tracks',
                    'Remove layer',
                    'Region start',
                    'Region end',
                    'Fade in',
                    'Fade out',
                ] as const
            ).flatMap((targetName) => [
                { targetName, key: 'Delete' as const },
                { targetName, key: 'Backspace' as const },
            ])
        )(
            'claims $key on focused $targetName so selected clips and the layer remain intact',
            async ({ targetName, key }) => {
                render(<Host />);

                const isUnclaimed = await pressKey(nonRegionTargets[targetName](), { key, code: key });

                expect(isUnclaimed).toBe(false);
                expect(clipIds()).toEqual(['clip-1']);
                expect(selectedClips()).toEqual(['clip-1']);
                expect(adjustmentLayerStore.value?.layers).toHaveLength(1);
                expect(regions()).toEqual([[4, 12, 1, 1]]);
                expect(undoSteps()).toBe(0);
            }
        );

        it.each(['row', 'Disable layer', 'Region start', 'Region end', 'Fade in', 'Fade out', 'region'] as const)(
            'claims Cmd+Backspace on focused %s so the marquee selection and clips remain intact',
            async (targetName) => {
                const marquee = { startBeat: 0, endBeat: 4, trackIds: ['track-1'] };
                clipSelectionStore.set({
                    selectedClipId: 'clip-1',
                    selectedClipIds: ['clip-1'],
                    marqueeSelection: marquee,
                });
                render(<Host />);

                const isUnclaimed = await pressKey(modBackspaceTargets[targetName](), {
                    key: 'Backspace',
                    code: 'Backspace',
                    metaKey: true,
                });

                expect(isUnclaimed).toBe(false);
                expect(clipSelectionStore.value?.marqueeSelection).toEqual(marquee);
                expect(clipIds()).toEqual(['clip-1']);
                expect(adjustmentLayerStore.value?.layers).toHaveLength(1);
                expect(regions()).toEqual([[4, 12, 1, 1]]);
                expect(undoSteps()).toBe(0);
            }
        );

        it.each(['Delete', 'Backspace'] as const)(
            'removes the focused region on %s without deleting the selected clip',
            async (key) => {
                render(<Host />);

                const isUnclaimed = await pressKey(handles.body(), { key, code: key });

                expect(isUnclaimed).toBe(false);
                expect(regions()).toEqual([]);
                expect(clipIds()).toEqual(['clip-1']);
                expect(selectedClips()).toEqual(['clip-1']);
                expect(undoSteps()).toBe(1);
            }
        );
    });

    describe('Alt+click and Alt+drag on adjustment layer rows and regions', () => {
        it.each(HANDLE_NAMES)('does not add a region on Alt+click on the %s', async (name) => {
            render(<Host />);
            const target = handles[name]();

            await act(async () => {
                fireEvent.mouseDown(target, { altKey: true, button: 0, clientX: 60 });
                fireEvent.mouseUp(window, { button: 0, clientX: 60 });
                fireEvent.click(target, { altKey: true, button: 0, clientX: 60 });
            });

            expect(regions()).toEqual([[4, 12, 1, 1]]);
            expect(undoSteps()).toBe(0);
        });

        it.each([
            { name: 'body', startX: 50, releaseX: 70, expected: [6, 14, 1, 1] },
            { name: 'start grip', startX: 40, releaseX: 50, expected: [5, 12, 1, 1] },
            { name: 'end grip', startX: 120, releaseX: 140, expected: [4, 14, 1, 1] },
            { name: 'fade in', startX: 50, releaseX: 70, expected: [4, 12, 3, 1] },
            { name: 'fade out', startX: 110, releaseX: 90, expected: [4, 12, 1, 3] },
        ] as const)(
            'does not add a duplicate region when Alt+dragging the $name and releasing over free space',
            async ({ name, startX, releaseX, expected }) => {
                render(<Host />);
                const handle = handles[name]();

                fireEvent.mouseDown(handle, { altKey: true, button: 0, clientX: startX });
                await movePointer(releaseX);
                await act(async () => {
                    fireEvent.mouseUp(window, { button: 0, clientX: releaseX });
                    fireEvent.click(screen.getByRole('row'), { altKey: true, button: 0, clientX: releaseX });
                });

                expect(regions()).toEqual([expected]);
                expect(undoSteps()).toBe(1);
            }
        );

        it.each(['Disable layer', 'Affected tracks', 'Remove layer'] as const)(
            'does not add a region when Alt+clicking the %s button and releasing on the row',
            async (buttonName) => {
                render(<Host />);
                const button = screen.getByRole('button', { name: buttonName });
                const row = screen.getByRole('row');

                await act(async () => {
                    fireEvent.mouseDown(button, { altKey: true, button: 0, clientX: 200 });
                    fireEvent.click(row, { altKey: true, button: 0, clientX: 200 });
                });

                expect(regions()).toEqual([[4, 12, 1, 1]]);
                expect(undoSteps()).toBe(0);
            }
        );

        it('adds a region at the pressed beat when mousedown and click beats differ on free space', async () => {
            render(<Host />);
            const row = screen.getByRole('row');

            await act(async () => {
                fireEvent.mouseDown(row, { altKey: true, button: 0, clientX: 200 });
                fireEvent.click(row, { altKey: true, button: 0, clientX: 280 });
            });

            expect(regions()).toHaveLength(2);
            expect(regions()).toContainEqual([20, 24, 0.25, 0.25]);
            expect(undoSteps()).toBe(1);
        });

        it('adds a region at the pressed beat when Alt+click starts on free space and releases over a region', async () => {
            render(<Host />);
            const row = screen.getByRole('row');

            await act(async () => {
                fireEvent.mouseDown(row, { altKey: true, button: 0, clientX: 200 });
                fireEvent.click(row, { altKey: true, button: 0, clientX: 60 });
            });

            expect(regions()).toHaveLength(2);
            expect(regions()).toContainEqual([20, 24, 0.25, 0.25]);
            expect(undoSteps()).toBe(1);
        });

        it.each([
            { label: 'mousedown without Alt and click with Alt', downAlt: false, clickAlt: true },
            { label: 'mousedown with Alt and click without Alt', downAlt: true, clickAlt: false },
        ])('does not add a region on $label', async ({ downAlt, clickAlt }) => {
            render(<Host />);
            const row = screen.getByRole('row');

            await act(async () => {
                fireEvent.mouseDown(row, { altKey: downAlt, button: 0, clientX: 200 });
                fireEvent.click(row, { altKey: clickAlt, button: 0, clientX: 200 });
            });

            expect(regions()).toEqual([[4, 12, 1, 1]]);
            expect(undoSteps()).toBe(0);
        });

        it('does not add a region on a synthetic Alt+click directly on a region body with no mousedown', async () => {
            render(<Host />);

            await act(async () => {
                fireEvent.click(handles.body(), { altKey: true, button: 0, clientX: 200 });
            });

            expect(regions()).toEqual([[4, 12, 1, 1]]);
            expect(undoSteps()).toBe(0);
        });
    });

    describe('layer context menu live state', () => {
        const seedMixLayer = (mix = 0.5): void => {
            adjustmentLayerStore.set({
                layers: [
                    {
                        id: 'l1',
                        name: 'EQ',
                        effectType: 'eq',
                        parameters: [],
                        affectedTrackIds: [],
                        insertionIndex: 0,
                        enabled: true,
                        mix,
                        color: '#ff0000',
                        regions: [{ id: 'r1', startBeat: 4, endBeat: 12, blend: 1, fadeInBeats: 1, fadeOutBeats: 1 }],
                    },
                ],
            });
            flushAutomergeStorageWrites();
        };

        const seedTwoLayers = (): void => {
            adjustmentLayerStore.set({
                layers: [
                    {
                        id: 'l1',
                        name: 'EQ',
                        effectType: 'eq',
                        parameters: [],
                        affectedTrackIds: [],
                        insertionIndex: 0,
                        enabled: true,
                        mix: 0.5,
                        color: '#ff0000',
                        regions: [{ id: 'r1', startBeat: 4, endBeat: 12, blend: 1, fadeInBeats: 1, fadeOutBeats: 1 }],
                    },
                    {
                        id: 'l2',
                        name: 'Reverb',
                        effectType: 'reverb',
                        parameters: [],
                        affectedTrackIds: [],
                        insertionIndex: 1,
                        enabled: true,
                        mix: 0.5,
                        color: '#0088ff',
                        regions: [],
                    },
                ],
            });
            flushAutomergeStorageWrites();
        };

        const openLayerMenuByPointer = (layerName = 'EQ'): HTMLElement => {
            fireEvent.contextMenu(screen.getByRole('row', { name: `${layerName} adjustment layer` }), {
                clientX: 20,
                clientY: 10,
            });
            return screen.getByRole('menu');
        };

        const openRegionMenuByPointer = (): HTMLElement => {
            fireEvent.contextMenu(handles.body(), { clientX: 50, clientY: 10 });
            return screen.getByRole('menu');
        };

        const getMixSlider = (menu: HTMLElement): HTMLElement => within(menu).getByRole('slider', { name: 'Mix' });

        const currentMix = (): number | undefined => adjustmentLayerStore.value?.layers[0]?.mix;

        beforeEach(() => {
            seedMixLayer(0.5);
        });

        it('steps the mix slider cleanly with ArrowLeft, ArrowRight, Home, and End', async () => {
            render(<Host />);
            const menu = openLayerMenuByPointer();
            const slider = getMixSlider(menu);
            expect(slider).toHaveAttribute('aria-valuenow', '0.5');

            act(() => slider.focus());
            for (const _step of [1, 2, 3]) {
                await press(slider, 'ArrowLeft');
            }
            expect(Number(slider.getAttribute('aria-valuenow'))).toBeCloseTo(0.47, 5);
            expect(currentMix()).toBeCloseTo(0.47, 5);

            for (const _step of [1, 2]) {
                await press(slider, 'ArrowRight');
            }
            expect(Number(slider.getAttribute('aria-valuenow'))).toBeCloseTo(0.49, 5);
            expect(currentMix()).toBeCloseTo(0.49, 5);

            await press(slider, 'Home');
            expect(slider).toHaveAttribute('aria-valuenow', '0');
            expect(currentMix()).toBe(0);

            await press(slider, 'End');
            expect(slider).toHaveAttribute('aria-valuenow', '1');
            expect(currentMix()).toBe(1);
        });

        it('updates the open layer menu slider when mix changes externally and on undo', async () => {
            render(<Host />);
            const menu = openLayerMenuByPointer();
            const slider = getMixSlider(menu);
            expect(Number(slider.getAttribute('aria-valuenow'))).toBe(0.5);

            await act(async () => {
                await executeAppAction({ type: 'setLayerMix', payload: { layerId: 'l1', mix: 0.25 } });
            });
            expect(Number(slider.getAttribute('aria-valuenow'))).toBe(0.25);

            await act(async () => {
                await undo();
            });
            expect(Number(slider.getAttribute('aria-valuenow'))).toBe(0.5);
        });

        it('updates the open layer menu toggle label and name when the layer changes externally', async () => {
            render(<Host />);
            const menu = openLayerMenuByPointer();
            expect(within(menu).getByText('EQ')).toBeInTheDocument();
            expect(within(menu).getByRole('button', { name: 'Disable Layer' })).toBeInTheDocument();

            await act(async () => {
                await executeAppAction({ type: 'toggleAdjustmentLayer', payload: { layerId: 'l1' } });
            });
            expect(within(menu).getByRole('button', { name: 'Enable Layer' })).toBeInTheDocument();

            act(() => {
                const current = adjustmentLayerStore.value?.layers[0];
                if (current) {
                    adjustmentLayerStore.set({ layers: [{ ...current, name: 'Warm Tape' }] });
                }
            });
            expect(within(menu).getByText('Warm Tape')).toBeInTheDocument();
            expect(within(menu).queryByText('EQ')).not.toBeInTheDocument();
        });

        it('updates the open region menu header when region bounds change externally', async () => {
            render(<Host />);
            const menu = openRegionMenuByPointer();
            expect(within(menu).getByText('Region: 4.0–12.0')).toBeInTheDocument();

            await act(async () => {
                await executeAppAction({
                    type: 'moveAdjustmentRegion',
                    payload: { regionId: 'r1', startBeat: 6, endBeat: 14 },
                });
            });
            expect(within(menu).getByText('Region: 6.0–14.0')).toBeInTheDocument();
        });

        it('closes the layer menu when the layer is deleted and does not reopen it on undo', async () => {
            seedTwoLayers();
            render(<Host />);
            openLayerMenuByPointer('EQ');
            expect(screen.getByRole('menu')).toBeInTheDocument();

            await act(async () => {
                await executeAppAction({ type: 'removeAdjustmentLayer', payload: { layerId: 'l1' } });
            });
            expect(adjustmentLayerStore.value?.layers).toHaveLength(1);
            expect(screen.getByRole('row', { name: 'Reverb adjustment layer' })).toBeInTheDocument();
            expect(screen.queryByRole('menu')).not.toBeInTheDocument();

            await act(async () => {
                await undo();
            });
            expect(adjustmentLayerStore.value?.layers).toHaveLength(2);
            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        });

        it('closes the region menu when the layer is deleted and does not reopen it on undo', async () => {
            seedTwoLayers();
            render(<Host />);
            openRegionMenuByPointer();
            expect(screen.getByRole('menu')).toBeInTheDocument();

            await act(async () => {
                await executeAppAction({ type: 'removeAdjustmentLayer', payload: { layerId: 'l1' } });
            });
            expect(adjustmentLayerStore.value?.layers).toHaveLength(1);
            expect(screen.getByRole('row', { name: 'Reverb adjustment layer' })).toBeInTheDocument();
            expect(screen.queryByRole('menu')).not.toBeInTheDocument();

            await act(async () => {
                await undo();
            });
            expect(adjustmentLayerStore.value?.layers).toHaveLength(2);
            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        });

        it('closes the region menu when the region is deleted and does not reopen it on undo', async () => {
            render(<Host />);
            openRegionMenuByPointer();
            expect(screen.getByRole('menu')).toBeInTheDocument();

            await act(async () => {
                await executeAppAction({ type: 'removeAdjustmentRegion', payload: { layerId: 'l1', regionId: 'r1' } });
            });
            expect(screen.queryByRole('menu')).not.toBeInTheDocument();

            await act(async () => {
                await undo();
            });
            expect(adjustmentLayerStore.value?.layers[0]?.regions).toHaveLength(1);
            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        });

        it('follows live mix updates for a Shift+F10 menu and closes on Escape or outside mousedown', async () => {
            render(<Host />);
            const row = screen.getByRole('row');
            act(() => row.focus());
            await act(async () => {
                fireEvent.keyDown(row, { key: 'F10', code: 'F10', shiftKey: true });
            });

            const menu = screen.getByRole('menu');
            const slider = getMixSlider(menu);
            expect(Number(slider.getAttribute('aria-valuenow'))).toBe(0.5);

            await act(async () => {
                await executeAppAction({ type: 'setLayerMix', payload: { layerId: 'l1', mix: 0.75 } });
            });
            expect(Number(slider.getAttribute('aria-valuenow'))).toBe(0.75);

            await press(menu, 'Escape');
            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
            expect(row).toHaveFocus();

            act(() => row.focus());
            await act(async () => {
                fireEvent.keyDown(row, { key: 'F10', code: 'F10', shiftKey: true });
            });
            expect(screen.getByRole('menu')).toBeInTheDocument();

            await act(async () => {
                fireEvent.mouseDown(document.body);
            });
            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        });
    });
});
