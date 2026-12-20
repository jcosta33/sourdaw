import { change, from, load, save, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, undoHistoryStore } from '#/modules/Command/stores';
import { executeAppAction, registerProductionCommandHandlers, undo } from '#/modules/Command/useCases';

import { setActiveYeastDevice, yeastStore } from '../../stores/yeastStore';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

// The session mirror round trip for a coalesced Yeast gesture (#2111): the
// group's entries persist to sessionStorage, a fresh module graph rehydrates
// them (proving the generated argument schemas accept the guarded forward,
// inverse and redo payloads), and the rehydrated inverses still re-execute
// against live rack state.

const UNDO_SESSION_KEY = 'sourdaw-undo-session';
const DEVICE_ID = 'device-mirror';

type RootDocument = { yeast?: unknown };
type HistoryEntry = NonNullable<typeof undoHistoryStore.value>['past'][number];

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The project's one Yeast track: an edit naming the pinned device is only writable while its device is in the project. */
function yeastProjectTracks(): [ReturnType<typeof createTrack>] {
    return [
        {
            ...createTrack({
                id: 'midi-track',
                initialAlternativeId: 'alt-1',
                name: 'Track 1',
                kind: 'midi',
                withoutDefaultDevice: true,
            }),
            devices: [{ id: DEVICE_ID, name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }],
        },
    ];
}

function mirroredEntries(entries: unknown): Record<string, unknown>[] {
    if (!Array.isArray(entries)) {
        throw new TypeError('Expected a mirrored history stack');
    }
    return entries.map((entry) => {
        if (!isRecord(entry)) {
            throw new TypeError('Expected a mirrored history entry');
        }
        // serializeSessionActionEntry adds only these operation-version fields.
        const historyEntry = structuredClone(entry);
        delete historyEntry.actionOperationVersion;
        delete historyEntry.inverseActionOperationVersion;
        delete historyEntry.redoActionOperationVersion;
        return historyEntry;
    });
}

async function waitForMirroredHistory(past: readonly HistoryEntry[], future: readonly HistoryEntry[]): Promise<void> {
    await vi.waitFor(() => {
        const raw = sessionStorage.getItem(UNDO_SESSION_KEY);
        expect(raw).not.toBeNull();
        const persisted: unknown = JSON.parse(raw!);
        if (!isRecord(persisted)) {
            throw new TypeError('Expected a mirrored history record');
        }
        expect(mirroredEntries(persisted.past)).toEqual(past);
        expect(mirroredEntries(persisted.future)).toEqual(future);
    });
}

function configureInMemoryPort(getDocument: () => Doc<RootDocument>, setDocument: (doc: Doc<RootDocument>) => void) {
    configureAutomergeStoragePort({
        getDoc: getDocument,
        getSemanticMessage: () => undefined,
        hasDoc: () => true,
        mutateDoc: ({ changeFn }) => {
            setDocument(change(getDocument(), (draft) => changeFn(draft as unknown as Record<string, unknown>)));
        },
    });
}

describe('Yeast undo session mirror (#2111)', () => {
    let document: Doc<RootDocument>;
    let cleanupReopenedGraph: (() => void) | null = null;

    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        cleanupReopenedGraph = null;
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        undoHistoryStore.set({ past: [], future: [] });
        document = from({});
        configureInMemoryPort(
            () => document,
            (doc) => {
                document = doc;
            }
        );
        trackStore.set({ tracks: yeastProjectTracks(), selectedTrackId: 'midi-track', ghostClips: [] });
        yeastStore.hydrate();
        setActiveYeastDevice(DEVICE_ID);
        yeastStore.set({
            processors: [{ id: 'arp-1', type: 'arpeggiator', name: 'Arp', bypassed: false, params: { gate: 0.8 } }],
            uiLevel: 3,
        });

        // Boot registration: handlers plus the session contracts that let the
        // mirror persist Yeast entries at all.
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
    });

    afterEach(() => {
        cleanupReopenedGraph?.();
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        setActiveYeastDevice(null);
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        sessionStorage.removeItem(UNDO_SESSION_KEY);
    });

    it('persists a coalesced gesture, rehydrates it in a fresh graph, and re-executes its inverses', async () => {
        // One gesture: a drag settle plus a follow-up tweak within the window, each naming the panel's device.
        await executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { processorId: 'arp-1', paramId: 'gate', value: 1.0, expectedValue: 0.8, deviceId: DEVICE_ID },
        });
        await executeAppAction(
            {
                type: 'setYeastProcessorParam',
                payload: { processorId: 'arp-1', paramId: 'gate', value: 1.2, expectedValue: 1.0, deviceId: DEVICE_ID },
            },
            { coalesceWithPrevious: true }
        );
        expect(yeastStore.value?.processors[0]?.params?.gate).toBe(1.2);

        const livePast = undoHistoryStore.value?.past ?? [];
        expect(livePast).toHaveLength(2);
        await waitForMirroredHistory(livePast, []);

        // The mirror carries both entries with their shared group and guarded
        // inverse/redo payloads.
        const raw = sessionStorage.getItem(UNDO_SESSION_KEY);
        expect(raw).not.toBeNull();
        const persisted: unknown = JSON.parse(raw!);
        expect(isRecord(persisted) && Array.isArray(persisted.past)).toBe(true);
        const past = (persisted as { past: unknown[] }).past;
        expect(past).toHaveLength(2);
        const groupIds = new Set(past.map((entry) => (isRecord(entry) ? entry.groupId : undefined)));
        expect(groupIds.size).toBe(1);
        for (const entry of past) {
            if (!isRecord(entry)) {
                throw new Error('Expected every mirrored entry to be a record');
            }
            for (const key of ['action', 'inverseAction', 'redoAction'] as const) {
                const replayed = entry[key];
                if (replayed === null || replayed === undefined) {
                    // Both entries of this gesture carry a redo action.
                    expect(key).not.toBe('redoAction');
                }
            }
        }

        // A fresh module graph — the reopen. Production registration arms the
        // handlers AND the session contracts; the mirror rehydrates only what
        // the current argument contracts accept, so two surviving entries
        // prove the guarded forward, inverse and redo payloads all validate.
        vi.resetModules();
        const { getProductionCommandHandlerMaps: freshMaps } = await import('#/app/getProductionCommandHandlerMaps');
        const { registerProductionCommandHandlers: freshRegisterProduction } =
            await import('#/modules/Command/useCases');
        const { clearHandlerRegistry: freshClearRegistry, undoHistoryStore: freshUndoHistoryStore } =
            await import('#/modules/Command/stores');
        const { configureAutomergeStoragePort: freshConfigurePort, flushAutomergeStorageWrites: freshFlushWrites } =
            await import('#/infra/store/storage/createAutomergeStorage');
        const { setActiveYeastDevice: freshPin, yeastStore: freshYeastStore } = await import('../../stores/yeastStore');
        const { undo: freshUndo } = await import('#/modules/Command/useCases');
        const { fillActionDispatchRegisteredPorts: fillFreshPorts } =
            await import('#/app/__tests__/fillActionDispatchRegisteredPorts');
        fillFreshPorts();

        document = from({});
        freshConfigurePort({
            getDoc: () => document,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                document = change(document, (draft) => changeFn(draft as unknown as Record<string, unknown>));
            },
        });
        cleanupReopenedGraph = () => {
            freshFlushWrites();
            freshConfigurePort(null);
            freshPin(null);
            freshClearRegistry();
        };
        const { trackStore: freshTrackStore } = await import('#/modules/Arrangement/stores');
        freshTrackStore.set({ tracks: yeastProjectTracks(), selectedTrackId: 'midi-track', ghostClips: [] });
        freshYeastStore.hydrate();
        freshPin(DEVICE_ID);
        // The reopened project carries the post-gesture rack state.
        freshYeastStore.set({
            processors: [{ id: 'arp-1', type: 'arpeggiator', name: 'Arp', bypassed: false, params: { gate: 1.2 } }],
            uiLevel: 3,
        });
        freshRegisterProduction(freshMaps({ canMutateBranchMetadata: () => true }));

        const rehydrated = freshUndoHistoryStore.value?.past ?? [];
        expect(rehydrated).toHaveLength(2);
        expect(new Set(rehydrated.map((entry) => entry.groupId)).size).toBe(1);
        for (const entry of rehydrated) {
            expect(entry.kind === 'action' && entry.inverseAction).toBeTruthy();
            // The device each inverse and redo was stamped with survives the persisted round trip.
            expect(entry.kind === 'action' && entry.inverseAction?.payload).toMatchObject({ deviceId: DEVICE_ID });
            expect(entry.kind === 'action' && entry.redoAction?.payload).toMatchObject({ deviceId: DEVICE_ID });
        }

        // The registered inverses re-execute: one undo reverts the whole
        // reopened gesture against live rack state.
        const result = await freshUndo();
        expect(result.headConsumed).toBe(true);
        expect(freshYeastStore.value?.processors[0]?.params?.gate).toBe(0.8);
        freshFlushWrites();
        await waitForMirroredHistory(
            freshUndoHistoryStore.value?.past ?? [],
            freshUndoHistoryStore.value?.future ?? []
        );
    });

    it('rehydrates a saved empty Arpeggiator add capture and redoes its exact old shape', async () => {
        await executeAppAction({
            type: 'addYeastProcessor',
            // A fresh add names the pinned device, whose track is in the project.
            payload: { processorId: 'old-arp', type: 'arpeggiator', name: 'Old Arp', deviceId: DEVICE_ID },
        });
        await undo();
        const pending = undoHistoryStore.value?.future.at(-1);
        if (pending?.kind !== 'action' || pending.inverseAction?.type !== 'removeYeastProcessor') {
            throw new Error('Expected a pending Arpeggiator add');
        }
        const oldEntry = {
            ...pending,
            inverseAction: {
                ...pending.inverseAction,
                payload: {
                    ...pending.inverseAction.payload,
                    expectedProcessor: { ...pending.inverseAction.payload.expectedProcessor, params: {} },
                },
            },
        };
        undoHistoryStore.set({ past: [], future: [oldEntry] });
        const savedProject = save(document);
        await waitForMirroredHistory([], [oldEntry]);
        const stored: unknown = JSON.parse(sessionStorage.getItem(UNDO_SESSION_KEY)!);
        if (!isRecord(stored) || !Array.isArray(stored.future)) {
            throw new Error('Expected the saved future stack');
        }
        expect(stored.future[0]).toMatchObject({
            inverseAction: { type: 'removeYeastProcessor', payload: { expectedProcessor: { params: {} } } },
        });
        expect(stored.future[0]).toHaveProperty(['inverseAction', 'payload', 'expectedProcessor', 'params'], {});

        vi.resetModules();
        const { getProductionCommandHandlerMaps: freshMaps } = await import('#/app/getProductionCommandHandlerMaps');
        const {
            redo: freshRedo,
            registerProductionCommandHandlers: freshRegister,
            undo: freshUndo,
        } = await import('#/modules/Command/useCases');
        const { clearHandlerRegistry: freshClearRegistry, undoHistoryStore: freshHistory } =
            await import('#/modules/Command/stores');
        const { configureAutomergeStoragePort: freshConfigurePort, flushAutomergeStorageWrites: freshFlushWrites } =
            await import('#/infra/store/storage/createAutomergeStorage');
        const {
            setActiveYeastDevice: freshPin,
            yeastStore: freshYeastStore,
            readYeastRack: freshReadRack,
        } = await import('../../stores/yeastStore');
        const { fillActionDispatchRegisteredPorts: fillFreshPorts } =
            await import('#/app/__tests__/fillActionDispatchRegisteredPorts');
        fillFreshPorts();

        document = load<RootDocument>(savedProject);
        freshConfigurePort({
            getDoc: () => document,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                document = change(document, (draft) => changeFn(draft as unknown as Record<string, unknown>));
            },
        });
        cleanupReopenedGraph = () => {
            freshFlushWrites();
            freshConfigurePort(null);
            freshPin(null);
            freshClearRegistry();
        };
        const { trackStore: freshTrackStore } = await import('#/modules/Arrangement/stores');
        freshTrackStore.set({ tracks: yeastProjectTracks(), selectedTrackId: 'midi-track', ghostClips: [] });
        freshYeastStore.hydrate();
        freshPin(DEVICE_ID);
        expect(freshYeastStore.value).not.toBeNull();
        expect(freshReadRack(DEVICE_ID).processors).toHaveLength(1);
        freshRegister(freshMaps({ canMutateBranchMetadata: () => true }));
        const rehydrated = freshHistory.value?.future.at(-1);
        if (
            rehydrated?.kind !== 'action' ||
            rehydrated.action.type !== 'addYeastProcessor' ||
            rehydrated.inverseAction?.type !== 'removeYeastProcessor'
        ) {
            throw new Error('Expected the saved add capture to rehydrate');
        }
        expect(rehydrated.inverseAction.payload.expectedProcessor.params).toEqual({});

        await freshRedo();
        freshFlushWrites();
        expect(freshHistory.value?.future).toHaveLength(0);
        expect(freshReadRack(DEVICE_ID).processors.find((entry) => entry.id === 'old-arp')?.params ?? {}).toEqual({});
        expect(structuredClone(document.yeast)).toMatchObject({
            racks: { [DEVICE_ID]: { processors: { 'old-arp': { deleted: false, value: { params: {} } } } } },
        });
        expect(structuredClone(document.yeast)).toHaveProperty(
            ['racks', DEVICE_ID, 'processors', 'old-arp', 'value', 'params'],
            {}
        );
        expect(freshHistory.value?.past.at(-1)).toBe(rehydrated);
        expect(rehydrated.inverseAction.payload.expectedProcessor.params).toEqual({});
        await waitForMirroredHistory([rehydrated], []);

        await freshUndo();
        freshFlushWrites();
        expect(freshReadRack(DEVICE_ID).processors.some((entry) => entry.id === 'old-arp')).toBe(false);
        await waitForMirroredHistory([], freshHistory.value?.future ?? []);
    });
});
