import { type ReactElement } from 'react';

import { change, from, type Doc } from '@automerge/automerge';
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import { redo, undo } from '#/modules/Command/useCases';

import { readYeastRack, setActiveYeastDevice, yeastStore } from '../../../stores/yeastStore';
import { useYeastParamActions, type YeastParamActions } from '../useYeastParamActions';

const runtimeMocks = vi.hoisted(() => ({
    applyProjection: vi.fn(() => Promise.resolve()),
}));

vi.mock('../../../engine/yeastRuntime', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../engine/yeastRuntime')>()),
    applyYeastRuntimeProjection: runtimeMocks.applyProjection,
    getYeastRuntimeStatus: vi.fn(() => 'ready'),
    getYeastRuntimeError: vi.fn(() => undefined),
}));

type RootDocument = { yeast?: unknown };

const DEVICE_ID = 'device-hook';
const OTHER_DEVICE_ID = 'device-other';

function createYeastTrack(trackId: string, deviceId: string): ReturnType<typeof createTrack> {
    return {
        ...createTrack({
            id: trackId,
            initialAlternativeId: `${trackId}-alt`,
            name: trackId,
            kind: 'midi',
            withoutDefaultDevice: true,
        }),
        devices: [{ id: deviceId, name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }],
    };
}

function Harness({ onReady }: { onReady: (actions: YeastParamActions) => void }): ReactElement | null {
    const actions = useYeastParamActions();
    onReady(actions);
    return null;
}

/** Lets the chained settle dispatches (and the undo entries they record) land. */
async function flushDispatches(entryCount = 0): Promise<void> {
    await waitFor(() => {
        expect(undoHistoryStore.value?.past.length ?? 0).toBeGreaterThanOrEqual(entryCount);
    });
}

describe('useYeastParamActions knob settle coalescing (#2111)', () => {
    let document: Doc<RootDocument>;
    let actions: YeastParamActions | null = null;

    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        undoHistoryStore.set({ past: [], future: [] });
        document = from({});
        configureAutomergeStoragePort({
            getDoc: () => document,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                document = change(document, (draft) => changeFn(draft as unknown as Record<string, unknown>));
            },
        });
        trackStore.set({
            tracks: [createYeastTrack('track-hook', DEVICE_ID)],
            selectedTrackId: 'track-hook',
            ghostClips: [],
        });
        yeastStore.hydrate();
        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({
            processors: [{ id: 'arp-1', type: 'arpeggiator', name: 'Arp', bypassed: false, params: { gate: 0.8 } }],
            uiLevel: 3,
        });
        runtimeMocks.applyProjection.mockResolvedValue(undefined);

        clearHandlerRegistry();
        for (const handlerMap of getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true })) {
            registerHandlerMap(handlerMap);
        }
    });

    afterEach(async () => {
        await flushDispatches();
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        setActiveYeastDevice(null);
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        actions = null;
    });

    it('names the device pinned when each settle happens, even when a queued settle runs after the pin moves', async () => {
        trackStore.set({
            tracks: [createYeastTrack('track-hook', DEVICE_ID), createYeastTrack('track-other', OTHER_DEVICE_ID)],
            selectedTrackId: 'track-hook',
            ghostClips: [],
        });
        render(<Harness onReady={(captured) => (actions = captured)} />);

        // Two settles on one knob queue behind each other; the pin moves before either dispatch runs.
        act(() => {
            actions!.applyParam('arp-1', 'gate', 1.0);
            actions!.applyParam('arp-1', 'gate', 1.2);
            setActiveYeastDevice(OTHER_DEVICE_ID);
        });
        await flushDispatches(2);

        const payloads = (undoHistoryStore.value?.past ?? []).map((entry) =>
            entry.kind === 'action' ? entry.action.payload : null
        );
        expect(payloads).toEqual([
            expect.objectContaining({ value: 1.0, expectedValue: 0.8, deviceId: DEVICE_ID }),
            expect.objectContaining({ value: 1.2, expectedValue: 1.0, deviceId: DEVICE_ID }),
        ]);
        expect(readYeastRack(DEVICE_ID).processors[0]?.params?.gate).toBe(1.2);
        expect(readYeastRack(OTHER_DEVICE_ID).processors).toEqual([]);
    });

    it('coalesces two settles inside the window into one undo group that one undo reverts', async () => {
        render(<Harness onReady={(captured) => (actions = captured)} />);

        // A drag (transient samples, then its settle), then a NEW gesture — a
        // keyboard tweak with no drag open — arriving within the coalescing
        // window. The tweak coalesces into the drag's undo group.
        act(() => {
            actions!.applyParam('arp-1', 'gate', 1.0, true);
            actions!.applyParam('arp-1', 'gate', 1.0);
            actions!.applyParam('arp-1', 'gate', 1.2);
        });
        await flushDispatches(2);

        const past = undoHistoryStore.value?.past ?? [];
        expect(past).toHaveLength(2);
        expect(new Set(past.map((entry) => entry.groupId)).size).toBe(1);
        expect(yeastStore.value?.processors[0]?.params?.gate).toBe(1.2);

        const result = await undo();
        expect(result.headConsumed).toBe(true);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expect(yeastStore.value?.processors[0]?.params?.gate).toBe(0.8);
    });

    it('carries the expected guard read at commit time, not from a stale prop', async () => {
        render(<Harness onReady={(captured) => (actions = captured)} />);

        act(() => {
            actions!.applyParam('arp-1', 'gate', 1.0);
        });
        await flushDispatches();

        const entry = undoHistoryStore.value?.past[0];
        expect(entry?.kind).toBe('action');
        if (entry?.kind === 'action') {
            expect(entry.action.payload).toMatchObject({
                processorId: 'arp-1',
                paramId: 'gate',
                value: 1.0,
                expectedValue: 0.8,
            });
        }
    });

    it('keeps the knob drawing the thumb value mid-gesture and drops it once the write lands', async () => {
        render(<Harness onReady={(captured) => (actions = captured)} />);

        // Transient sample: the display overlay moves while truth does not.
        act(() => {
            actions!.applyParam('arp-1', 'gate', 1.3, true);
        });
        expect(actions!.displayValue('arp-1', 'gate', 0.8)).toBe(1.3);
        expect(actions!.displayParams('arp-1', undefined)).toEqual({ gate: 1.3 });
        const committed = { gate: 0.8, swing: 0 };
        expect(actions!.displayParams('arp-1', committed)).toEqual({ gate: 1.3, swing: 0 });
        expect(committed).toEqual({ gate: 0.8, swing: 0 });
        expect(yeastStore.value?.processors[0]?.params?.gate).toBe(0.8);

        // Settle: the overlay holds until the dispatch lands, then yields.
        act(() => {
            actions!.applyParam('arp-1', 'gate', 1.2);
        });
        await waitFor(() => {
            expect(yeastStore.value?.processors[0]?.params?.gate).toBe(1.2);
        });
        expect(actions!.displayValue('arp-1', 'gate', 1.2)).toBe(1.2);
        await waitFor(() => {
            expect(actions!.displayParams('arp-1', committed)).toBe(committed);
        });
    });

    it('undoes and redoes same-named knobs on different racks independently', async () => {
        trackStore.set({
            tracks: [createYeastTrack('track-hook', DEVICE_ID), createYeastTrack('track-other', OTHER_DEVICE_ID)],
            selectedTrackId: 'track-hook',
            ghostClips: [],
        });
        setActiveYeastDevice(OTHER_DEVICE_ID);
        yeastStore.set({
            processors: [{ id: 'arp-1', type: 'arpeggiator', name: 'Arp', bypassed: false, params: { gate: 0.6 } }],
            uiLevel: 3,
        });
        setActiveYeastDevice(DEVICE_ID);
        flushAutomergeStorageWrites();
        render(<Harness onReady={(captured) => (actions = captured)} />);

        act(() => {
            actions!.applyParam('arp-1', 'gate', 1.0, true);
        });
        const clock = vi.spyOn(performance, 'now').mockReturnValue(1000);
        try {
            act(() => {
                actions!.applyParam('arp-1', 'gate', 1.0);
            });
        } finally {
            clock.mockRestore();
        }

        await flushDispatches(1);
        await waitFor(() => expect(readYeastRack(DEVICE_ID).processors[0]?.params?.gate).toBe(1.0));

        const nextClock = vi.spyOn(performance, 'now').mockReturnValue(1100);
        try {
            act(() => {
                setActiveYeastDevice(OTHER_DEVICE_ID);
                actions!.applyParam('arp-1', 'gate', 1.2);
            });
        } finally {
            nextClock.mockRestore();
        }

        await flushDispatches(2);
        await waitFor(() => expect(readYeastRack(OTHER_DEVICE_ID).processors[0]?.params?.gate).toBe(1.2));

        flushAutomergeStorageWrites();
        expect(document.yeast).toMatchObject({
            racks: {
                [DEVICE_ID]: { processors: { 'arp-1': { value: { params: { gate: 1.0 } } } } },
                [OTHER_DEVICE_ID]: { processors: { 'arp-1': { value: { params: { gate: 1.2 } } } } },
            },
        });

        setActiveYeastDevice(DEVICE_ID);
        expect((await undo()).headConsumed).toBe(true);
        expect(readYeastRack(DEVICE_ID).processors[0]?.params?.gate).toBe(1.0);
        expect(readYeastRack(OTHER_DEVICE_ID).processors[0]?.params?.gate).toBe(0.6);

        setActiveYeastDevice(OTHER_DEVICE_ID);
        expect((await undo()).headConsumed).toBe(true);
        expect(readYeastRack(DEVICE_ID).processors[0]?.params?.gate).toBe(0.8);
        expect(readYeastRack(OTHER_DEVICE_ID).processors[0]?.params?.gate).toBe(0.6);

        await redo();
        expect(readYeastRack(DEVICE_ID).processors[0]?.params?.gate).toBe(1.0);
        expect(readYeastRack(OTHER_DEVICE_ID).processors[0]?.params?.gate).toBe(0.6);

        setActiveYeastDevice(DEVICE_ID);
        await redo();
        expect(readYeastRack(DEVICE_ID).processors[0]?.params?.gate).toBe(1.0);
        expect(readYeastRack(OTHER_DEVICE_ID).processors[0]?.params?.gate).toBe(1.2);
    });
});
