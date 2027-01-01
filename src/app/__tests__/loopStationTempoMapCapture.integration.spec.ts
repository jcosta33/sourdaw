import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore, takeLaneStore } from '#/modules/Arrangement/stores';
import { normalizeTrack } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, getHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeUserAppAction,
    undo,
    redo,
    registerProductionCommandHandlers,
} from '#/modules/Command/useCases';
import {
    captureProjectRevision,
    createCommandPreviewWorkspace,
    getCrdtDoc,
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { loopStationStore, type LoopStationState } from '#/modules/SessionLauncher/stores';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { type AppAction } from '#/utils/handlerContract';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { getProductionCommandHandlerMaps } from '../getProductionCommandHandlerMaps';

import { fillCommandRegisteredPorts } from './fillCommandRegisteredPorts';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

const originalLoopStation = structuredClone(loopStationStore.value);

function setSlotState(
    ...states: Array<'recording' | 'overdubbing' | 'queuedFinish' | 'finishing' | 'playing' | 'waiting'>
): void {
    const current = loopStationStore.value;
    if (!current) {
        throw new Error('Expected Loop Station to be initialized');
    }
    const slots: LoopStationState['slots'] = states.map((state, index) => ({
        id: `slot-${index}`,
        trackId: `audio-track-${index}`,
        row: index,
        column: 0,
        state,
        lengthBeats: state === 'recording' ? 0 : 4,
        layers: [],
        loopCount: 0,
        volume: 1,
        quantize: false,
        fadeBeats: 0,
    }));
    loopStationStore.set({ ...current, slots });
}

function seedAudioSource(): void {
    takeLaneStore.set({ lanes: [] });
    trackStore.set({
        tracks: [
            normalizeTrack({
                id: 'audio',
                name: 'Audio',
                kind: 'audio',
                clips: [
                    {
                        id: 'source',
                        trackId: 'audio',
                        name: 'Source',
                        type: 'audio',
                        startBeat: 0,
                        endBeat: 8,
                        audioBufferId: 'buffer',
                        audioOffsetBeats: 6,
                        fadeInBeats: 0,
                        fadeOutBeats: 0,
                        gain: 1,
                        color: '',
                        locked: false,
                        muted: false,
                    },
                ],
            }),
        ],
        selectedTrackId: null,
        ghostClips: [],
    });
}

describe('tempo map admission during Loop Station capture', () => {
    beforeEach(async () => {
        vi.clearAllMocks();
        fillCommandRegisteredPorts();
        resetCrdtProjectAuthority('Loop Station tempo map capture');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        clearUndoHistory();
        transportStore.set({ ...defaultTransportState, tempo: 120, playheadPosition: 0 });
        tempoMapStore.set({ changes: [] });
        setSlotState('playing');
        await executeAppAction({ type: 'editTempoMap', payload: { edit: { type: 'add', beat: 4, tempo: 112 } } });
        clearUndoHistory();
    });
    afterEach(() => {
        if (originalLoopStation) {
            loopStationStore.set(originalLoopStation);
        }
        clearUndoHistory();
        clearHandlerRegistry();
        removeCrdtDoc('root');
    });
    it.each([
        ['recording', { type: 'add', beat: 8, tempo: 137 }],
        ['overdubbing', { type: 'update', id: 'seed', tempo: 137 }],
        ['queuedFinish', { type: 'remove', id: 'seed' }],
        ['finishing', { type: 'replace', changes: [{ beat: 8, tempo: 137, curve: 'instant' }] }],
    ] as const)('refuses %s capture map edit and permits it after capture', async (state, edit) => {
        seedAudioSource();
        flushAutomergeStorageWrites();
        setSlotState('playing', state);
        const before = structuredClone(tempoMapStore.value);
        const document = getCrdtDoc('root');
        const sources = structuredClone(trackStore.value);
        const history = structuredClone(undoHistoryStore.value);
        const seed = before?.changes.find((row) => row.beat === 4);
        if (!before || !seed) {
            throw new Error('Expected the seeded beat-4 change');
        }
        const actualEdit = edit.type === 'update' || edit.type === 'remove' ? { ...edit, id: seed.id } : edit;
        const action = { type: 'editTempoMap', payload: { edit: actualEdit } } as const;
        await expect(executeAppAction(action)).rejects.toThrow(/Loop Station/u);
        expect(tempoMapStore.value).toEqual(before);
        expect(getCrdtDoc('root')).toBe(document);
        expect(trackStore.value).toEqual(sources);
        expect(undoHistoryStore.value).toEqual(history);
        setSlotState('playing', 'playing');
        await executeAppAction(action);
        const rows = tempoMapStore.value!.changes;
        const expectedRows = {
            add: [...before.changes, expect.objectContaining({ beat: 8, tempo: 137, curve: 'instant' })],
            update: before.changes.map((row) => (row.id === seed.id ? { ...row, tempo: 137 } : row)),
            remove: before.changes.filter((row) => row.id !== seed.id),
            replace: [expect.objectContaining({ beat: 8, tempo: 137, curve: 'instant' })],
        };
        expect(rows).toEqual(expectedRows[edit.type]);
        expect(trackStore.value?.tracks[0]?.clips[0]).toHaveProperty('audioOffsetSeconds');
        expect(undoHistoryStore.value?.past).toHaveLength(1);
    });
    it('rejects an invalid authored edit as a conflict during capture without changing the project', async () => {
        seedAudioSource();
        flushAutomergeStorageWrites();
        setSlotState('recording');
        const map = structuredClone(tempoMapStore.value);
        const sources = structuredClone(trackStore.value);
        const document = getCrdtDoc('root');
        const history = structuredClone(undoHistoryStore.value);
        const action = { type: 'editTempoMap', payload: { edit: { type: 'add', beat: -1, tempo: 137 } } } as const;
        const handler = getHandlerMap().editTempoMap;
        if (handler?.previewExecution !== 'isolated-project') {
            throw new Error('Expected tempo map handler');
        }
        expect(handler.execute(action)).toEqual({ status: 'conflict' });
        await expect(executeAppAction(action)).rejects.toThrow(
            /^Action conflicts with current project state: editTempoMap$/u
        );
        expect(notifyUser).not.toHaveBeenCalled();
        expect(tempoMapStore.value).toEqual(map);
        expect(trackStore.value).toEqual(sources);
        expect(getCrdtDoc('root')).toBe(document);
        expect(undoHistoryStore.value).toEqual(history);
    });
    it('rejects an inconsistent captured replay without changing the project or warning', async () => {
        seedAudioSource();
        flushAutomergeStorageWrites();
        await executeAppAction({ type: 'editTempoMap', payload: { edit: { type: 'add', beat: 8, tempo: 137 } } });
        const entry = undoHistoryStore.value?.past.at(-1);
        if (entry?.kind !== 'action' || entry.inverseAction?.type !== 'restoreTempoMapEdit') {
            throw new Error('Expected a tempo map inverse');
        }
        const inverse = entry.inverseAction;
        const malformed: Extract<AppAction, { type: 'restoreTempoMapEdit' }> = {
            ...inverse,
            payload: { ...inverse.payload, rowDirection: 'apply', sourceDirection: 'restore' },
        };
        const handler = getHandlerMap().restoreTempoMapEdit;
        if (handler?.previewExecution !== 'isolated-project') {
            throw new Error('Expected tempo map replay handler');
        }
        setSlotState('recording');
        const map = structuredClone(tempoMapStore.value);
        const sources = structuredClone(trackStore.value);
        const document = getCrdtDoc('root');
        const history = structuredClone(undoHistoryStore.value);
        expect(handler.canReapplyAfterDivergence?.(inverse)).toBe(true);
        expect(handler.canReapplyAfterDivergence?.(malformed)).toBe(false);
        expect(handler.describe(inverse)).toEqual({ label: 'Restore tempo-map edit', inverseAction: null });
        expect(handler.execute(malformed)).toEqual({ status: 'conflict' });
        await expect(executeAppAction(malformed)).rejects.toThrow(
            /^Action conflicts with current project state: restoreTempoMapEdit$/u
        );
        expect(notifyUser).not.toHaveBeenCalled();
        expect(tempoMapStore.value).toEqual(map);
        expect(trackStore.value).toEqual(sources);
        expect(getCrdtDoc('root')).toBe(document);
        expect(undoHistoryStore.value).toEqual(history);
    });
    it('allows true no-ops during capture', async () => {
        setSlotState('recording');
        const seed = tempoMapStore.value?.changes.find((row) => row.beat === 4);
        if (!seed) {
            throw new Error('Expected the seeded beat-4 change');
        }
        await executeAppAction({
            type: 'editTempoMap',
            payload: { edit: { type: 'update', id: seed.id, tempo: 112 } },
        });
        expect(undoHistoryStore.value?.past).toHaveLength(0);
    });
    it('warns for a user edit and retains replay history until capture ends', async () => {
        const action = { type: 'editTempoMap', payload: { edit: { type: 'add', beat: 8, tempo: 137 } } } as const;
        setSlotState('recording');
        await executeUserAppAction(action);
        expect(notifyUser).toHaveBeenCalledWith('Stop Loop Station capture before changing tempo.', 'warning');
        setSlotState('playing');
        await executeAppAction(action);
        const written = structuredClone(tempoMapStore.value);
        const past = structuredClone(undoHistoryStore.value?.past);
        setSlotState('recording');
        vi.mocked(notifyUser).mockClear();
        const entry = undoHistoryStore.value?.past.at(-1);
        if (entry?.kind !== 'action' || entry.inverseAction?.type !== 'restoreTempoMapEdit') {
            throw new Error('Expected a tempo map inverse');
        }
        const inverse = entry.inverseAction;
        const handler = getHandlerMap().restoreTempoMapEdit;
        if (handler?.previewExecution !== 'isolated-project') {
            throw new Error('Expected isolated replay handler');
        }
        flushAutomergeStorageWrites();
        const workspace = createCommandPreviewWorkspace(captureProjectRevision());
        try {
            workspace.scope(() => {
                const result = handler.execute(inverse, {
                    actions: [inverse],
                    actionIndex: 0,
                    executionMode: 'isolated-preview',
                });
                expect(result).toMatchObject({ status: 'conflict', blocked: true });
            });
            expect(notifyUser).not.toHaveBeenCalled();
        } finally {
            workspace.release();
        }
        await undo();
        expect(notifyUser).toHaveBeenCalledTimes(1);
        expect(notifyUser).toHaveBeenCalledWith('Stop Loop Station capture before changing tempo.', 'warning');
        expect(tempoMapStore.value).toEqual(written);
        expect(undoHistoryStore.value?.past).toEqual(past);
        setSlotState('playing');
        await undo();
        const undone = structuredClone(tempoMapStore.value);
        const future = structuredClone(undoHistoryStore.value?.future);
        setSlotState('overdubbing');
        vi.mocked(notifyUser).mockClear();
        await redo();
        expect(notifyUser).toHaveBeenCalledTimes(1);
        expect(notifyUser).toHaveBeenCalledWith('Stop Loop Station capture before changing tempo.', 'warning');
        expect(tempoMapStore.value).toEqual(undone);
        expect(undoHistoryStore.value?.future).toEqual(future);
        setSlotState('playing');
        await redo();
        expect(tempoMapStore.value).toEqual(written);
    });
    it('rechecks live capture after an isolated owner preview', async () => {
        seedAudioSource();
        flushAutomergeStorageWrites();
        const map = structuredClone(tempoMapStore.value);
        const document = getCrdtDoc('root');
        const sources = structuredClone(trackStore.value);
        const history = structuredClone(undoHistoryStore.value);
        const action: Extract<AppAction, { type: 'editTempoMap' }> = {
            type: 'editTempoMap',
            payload: { edit: { type: 'add', beat: 8, tempo: 137 } },
        };
        const handler = getHandlerMap().editTempoMap;
        if (handler?.previewExecution !== 'isolated-project') {
            throw new Error('Expected isolated preview handler');
        }
        const workspace = createCommandPreviewWorkspace(captureProjectRevision());
        try {
            workspace.scope(() => {
                handler.materializeCommandArguments?.(action);
                const result = handler.execute(action, {
                    actions: [action],
                    actionIndex: 0,
                    executionMode: 'isolated-preview',
                });
                if (!result) {
                    throw new Error('Expected a preview result');
                }
                try {
                    expect(result.status).toBe('written');
                    expect(tempoMapStore.value?.changes).toEqual([
                        ...map!.changes,
                        expect.objectContaining({ beat: 8, tempo: 137 }),
                    ]);
                    expect(trackStore.value?.tracks[0]?.clips[0]).toHaveProperty('audioOffsetSeconds');
                } finally {
                    result.commitValidation?.release();
                }
            });
        } finally {
            workspace.release();
        }
        expect(tempoMapStore.value).toEqual(map);
        expect(trackStore.value).toEqual(sources);
        setSlotState('recording');
        const request = { type: 'editTempoMap', payload: { edit: { type: 'add', beat: 8, tempo: 137 } } } as const;
        await expect(executeAppAction(request)).rejects.toThrow(/Loop Station/u);
        expect(tempoMapStore.value).toEqual(map);
        expect(getCrdtDoc('root')).toBe(document);
        expect(trackStore.value).toEqual(sources);
        expect(undoHistoryStore.value).toEqual(history);
        setSlotState('playing');
        await executeAppAction(request);
        expect(tempoMapStore.value?.changes).toEqual([
            ...map!.changes,
            expect.objectContaining({ beat: 8, tempo: 137 }),
        ]);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
    });
});
