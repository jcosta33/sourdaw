import { act, fireEvent, render, screen } from '@testing-library/react';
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

import { adjustmentLayerStore } from '../../../stores/adjustmentLayer';
import { setArrangementEventBus } from '../../../useCases/arrangementEventBus';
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
});
