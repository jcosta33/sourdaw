import * as Automerge from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, executeAppActionBatch, redo, undo } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import {
    getTimeSignatureAtBeat,
    getTimeSignatureSegmentAtBeat,
    type TimeSignatureChange,
} from '../../../models/TimeSignatureMap';
import { timeSignatureMapStore } from '../../../stores/timeSignatureMapStore';
import { defaultTransportState, transportStore } from '../../../stores/transportStore';
import { getTransportHandlers } from '../../../useCases/getTransportHandlers';
import { resolveTimeSignatureFieldState } from '../../../useCases/transportQueries/resolveTimeSignatureFieldState';

// Real handler, dispatch, CRDT authority, stores and undo history: setTimeSignature
// owns both the project base meter and any existing beat-0 meter event.

type RootDocument = {
    transport?: { timeSignatureNumerator: number; timeSignatureDenominator: number };
    timeSignatureMap?: { changes: TimeSignatureChange[] };
};

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

const NEBULA_DRIFT_CHANGES: readonly TimeSignatureChange[] = [
    { id: 'ts-0', beat: 0, numerator: 4, denominator: 4 },
    { id: 'ts-148', beat: 148, numerator: 6, denominator: 8 },
    { id: 'ts-160', beat: 160, numerator: 4, denominator: 4 },
];

const ALIGNED_NEBULA_DRIFT_CHANGES: readonly TimeSignatureChange[] = [
    { id: 'ts-0', beat: 0, numerator: 3, denominator: 4 },
    { id: 'ts-148', beat: 148, numerator: 6, denominator: 8 },
    { id: 'ts-160', beat: 160, numerator: 4, denominator: 4 },
];

function liveChanges(): readonly TimeSignatureChange[] {
    return timeSignatureMapStore.value?.changes ?? [];
}

function baseMeter(): { numerator: number; denominator: number } {
    const state = transportStore.value;
    if (!state) {
        throw new Error('Expected transport state');
    }
    return { numerator: state.timeSignatureNumerator, denominator: state.timeSignatureDenominator };
}

function meterAt(beat: number): { numerator: number; denominator: number } {
    const base = baseMeter();
    return getTimeSignatureAtBeat(liveChanges(), beat, base.numerator, base.denominator);
}

function loopTriple(): { loopStart: number; loopEnd: number; isLooping: boolean } {
    const state = transportStore.value;
    if (!state) {
        throw new Error('Expected transport state');
    }
    return { loopStart: state.loopStart, loopEnd: state.loopEnd, isLooping: state.isLooping };
}

function seedProject(numerator: number, denominator: number, changes: readonly TimeSignatureChange[]): void {
    transportStore.set({
        ...defaultTransportState,
        timeSignatureNumerator: numerator,
        timeSignatureDenominator: denominator,
    });
    timeSignatureMapStore.set({ changes: [...changes] });
    flushAutomergeStorageWrites();
}

function readPersistedChanges(): readonly TimeSignatureChange[] | undefined {
    flushAutomergeStorageWrites();
    const document = getCrdtDoc<RootDocument>('root');
    return document === undefined ? undefined : Automerge.toJS(document).timeSignatureMap?.changes;
}

describe('setTimeSignature updates a beat-0 meter event to the new project starting meter', () => {
    beforeEach(() => {
        Container.clear();
        fillActionDispatchRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('set time signature beat zero meter');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getTransportHandlers());
        setNotificationEventBus(createEventBus<NotificationEvents>());
        clearUndoHistory();
        transportStore.set(defaultTransportState);
        timeSignatureMapStore.set({ changes: [] });
        trackStore.set(defaultTrackState);
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        clearUndoHistory();
        clearHandlerRegistry();
        configureAutomergeStoragePort(null);
        Container.clear();
        removeCrdtDoc('root');
    });

    it('aligns the Nebula Drift beat-0 change across store, CRDT authority, undo and redo', async () => {
        seedProject(4, 4, NEBULA_DRIFT_CHANGES);

        await executeAppAction({ type: 'setTimeSignature', payload: { numerator: 3, denominator: 4 } });

        expect(baseMeter()).toEqual({ numerator: 3, denominator: 4 });
        expect(liveChanges()).toEqual(ALIGNED_NEBULA_DRIFT_CHANGES);
        expect(meterAt(0)).toEqual({ numerator: 3, denominator: 4 });
        expect(getTimeSignatureSegmentAtBeat(liveChanges(), 0, 3, 4)).toMatchObject({
            startBeat: 0,
            numerator: 3,
            denominator: 4,
            endBeat: 148,
        });
        expect(
            resolveTimeSignatureFieldState({
                changes: liveChanges(),
                beat: 0,
                defaultNumerator: 3,
                defaultDenominator: 4,
            })
        ).toMatchObject({
            numerator: 3,
            denominator: 4,
            editTarget: 'base',
            differsFromBase: false,
            hasBeatZeroOverride: false,
        });
        expect(meterAt(148)).toEqual({ numerator: 6, denominator: 8 });
        expect(meterAt(160)).toEqual({ numerator: 4, denominator: 4 });
        expect(readPersistedChanges()).toEqual(ALIGNED_NEBULA_DRIFT_CHANGES);

        await undo();

        expect(baseMeter()).toEqual({ numerator: 4, denominator: 4 });
        expect(liveChanges()).toEqual(NEBULA_DRIFT_CHANGES);
        expect(meterAt(0)).toEqual({ numerator: 4, denominator: 4 });
        expect(meterAt(148)).toEqual({ numerator: 6, denominator: 8 });
        expect(meterAt(160)).toEqual({ numerator: 4, denominator: 4 });
        expect(readPersistedChanges()).toEqual(NEBULA_DRIFT_CHANGES);

        await redo();

        expect(baseMeter()).toEqual({ numerator: 3, denominator: 4 });
        expect(liveChanges()).toEqual(ALIGNED_NEBULA_DRIFT_CHANGES);
        expect(meterAt(0)).toEqual({ numerator: 3, denominator: 4 });
        expect(readPersistedChanges()).toEqual(ALIGNED_NEBULA_DRIFT_CHANGES);
    });

    it('updates only the base meter when the project has no time-signature changes', async () => {
        seedProject(4, 4, []);

        await executeAppAction({ type: 'setTimeSignature', payload: { numerator: 6, denominator: 8 } });

        expect(baseMeter()).toEqual({ numerator: 6, denominator: 8 });
        expect(liveChanges()).toEqual([]);
        expect(meterAt(0)).toEqual({ numerator: 6, denominator: 8 });
        expect(readPersistedChanges()).toEqual([]);

        await undo();

        expect(baseMeter()).toEqual({ numerator: 4, denominator: 4 });
        expect(liveChanges()).toEqual([]);
        expect(meterAt(0)).toEqual({ numerator: 4, denominator: 4 });

        await redo();

        expect(baseMeter()).toEqual({ numerator: 6, denominator: 8 });
        expect(liveChanges()).toEqual([]);
        expect(meterAt(0)).toEqual({ numerator: 6, denominator: 8 });
        expect(readPersistedChanges()).toEqual([]);
    });

    it('corrects a loaded base/beat-0 mismatch instead of skipping the request as a noop', async () => {
        const legacyChanges: readonly TimeSignatureChange[] = [{ id: 'ts-0', beat: 0, numerator: 4, denominator: 4 }];
        seedProject(3, 4, legacyChanges);

        expect(meterAt(0)).toEqual({ numerator: 4, denominator: 4 });

        await executeAppAction({ type: 'setTimeSignature', payload: { numerator: 3, denominator: 4 } });

        expect(baseMeter()).toEqual({ numerator: 3, denominator: 4 });
        expect(liveChanges()).toEqual([{ id: 'ts-0', beat: 0, numerator: 3, denominator: 4 }]);
        expect(meterAt(0)).toEqual({ numerator: 3, denominator: 4 });
        expect(readPersistedChanges()).toEqual([{ id: 'ts-0', beat: 0, numerator: 3, denominator: 4 }]);

        const entry = undoHistoryStore.value?.past[0];
        expect(entry?.kind === 'action' ? entry.inverseAction : null).toEqual({
            type: 'setTimeSignature',
            payload: { numerator: 4, denominator: 4, expectedNumerator: 3, expectedDenominator: 4 },
        });

        // The inverse is setTimeSignature, so undo restores the visible starting meter and
        // normalizes the hidden stale base to it.
        await undo();

        expect(baseMeter()).toEqual({ numerator: 4, denominator: 4 });
        expect(meterAt(0)).toEqual({ numerator: 4, denominator: 4 });
        expect(readPersistedChanges()).toEqual([{ id: 'ts-0', beat: 0, numerator: 4, denominator: 4 }]);

        await redo();

        expect(baseMeter()).toEqual({ numerator: 3, denominator: 4 });
        expect(meterAt(0)).toEqual({ numerator: 3, denominator: 4 });
        expect(readPersistedChanges()).toEqual([{ id: 'ts-0', beat: 0, numerator: 3, denominator: 4 }]);
    });

    it.each([
        { numerator: 0, denominator: 4 },
        { numerator: 4, denominator: 3 },
    ])('leaves both stores untouched for the invalid meter $numerator/$denominator', async (payload) => {
        seedProject(4, 4, NEBULA_DRIFT_CHANGES);

        await expect(executeAppAction({ type: 'setTimeSignature', payload })).rejects.toThrow();

        expect(baseMeter()).toEqual({ numerator: 4, denominator: 4 });
        expect(liveChanges()).toEqual(NEBULA_DRIFT_CHANGES);
        expect(readPersistedChanges()).toEqual(NEBULA_DRIFT_CHANGES);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
    });

    it('treats a request equal to the effective beat-0 override as a noop with no undo entry', async () => {
        const overrideChanges: readonly TimeSignatureChange[] = [{ id: 'ts-0', beat: 0, numerator: 3, denominator: 4 }];
        seedProject(4, 4, overrideChanges);

        expect(meterAt(0)).toEqual({ numerator: 3, denominator: 4 });

        await executeAppAction({ type: 'setTimeSignature', payload: { numerator: 3, denominator: 4 } });

        expect(baseMeter()).toEqual({ numerator: 4, denominator: 4 });
        expect(liveChanges()).toEqual(overrideChanges);
        expect(meterAt(0)).toEqual({ numerator: 3, denominator: 4 });
        expect(readPersistedChanges()).toEqual(overrideChanges);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
    });

    it('refuses a grouped add at beat 8 once the earlier setTimeSignature makes it mid-bar', async () => {
        seedProject(4, 4, NEBULA_DRIFT_CHANGES);

        const result = await executeAppActionBatch(
            [
                { type: 'setTimeSignature', payload: { numerator: 3, denominator: 4 } },
                { type: 'addTimeSignatureChange', payload: { beat: 8, numerator: 6, denominator: 8 } },
            ],
            { groupId: 'grouped-meter-add-mid-bar' }
        );

        expect(result.status).toBe('conflicted');
        if (result.status !== 'conflicted') {
            throw new Error('Expected the grouped add to conflict');
        }
        expect(result.reason).toContain('Beat 8 is not the start of a bar');

        expect(baseMeter()).toEqual({ numerator: 4, denominator: 4 });
        expect(liveChanges()).toEqual(NEBULA_DRIFT_CHANGES);
        expect(readPersistedChanges()).toEqual(NEBULA_DRIFT_CHANGES);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
    });

    it('commits a grouped setTimeSignature and add from the projected prefix map, and undo/redo replays it exactly', async () => {
        const groupedChanges: readonly TimeSignatureChange[] = [
            { id: 'ts-0', beat: 0, numerator: 3, denominator: 4 },
            { id: 'ts-12', beat: 12, numerator: 6, denominator: 8 },
            { id: 'ts-148', beat: 148, numerator: 6, denominator: 8 },
            { id: 'ts-160', beat: 160, numerator: 4, denominator: 4 },
        ];
        seedProject(4, 4, NEBULA_DRIFT_CHANGES);

        const result = await executeAppActionBatch(
            [
                { type: 'setTimeSignature', payload: { numerator: 3, denominator: 4 } },
                { type: 'addTimeSignatureChange', payload: { beat: 12, numerator: 6, denominator: 8 } },
            ],
            { groupId: 'grouped-meter-add-bar-line' }
        );

        expect(result.status).toBe('committed');
        expect(baseMeter()).toEqual({ numerator: 3, denominator: 4 });
        expect(liveChanges()).toEqual(groupedChanges);
        expect(meterAt(0)).toEqual({ numerator: 3, denominator: 4 });
        expect(meterAt(12)).toEqual({ numerator: 6, denominator: 8 });
        expect(meterAt(148)).toEqual({ numerator: 6, denominator: 8 });
        expect(meterAt(160)).toEqual({ numerator: 4, denominator: 4 });
        expect(readPersistedChanges()).toEqual(groupedChanges);

        await undo();

        expect(baseMeter()).toEqual({ numerator: 4, denominator: 4 });
        expect(liveChanges()).toEqual(NEBULA_DRIFT_CHANGES);
        expect(meterAt(0)).toEqual({ numerator: 4, denominator: 4 });
        expect(readPersistedChanges()).toEqual(NEBULA_DRIFT_CHANGES);

        await redo();

        expect(baseMeter()).toEqual({ numerator: 3, denominator: 4 });
        expect(liveChanges()).toEqual(groupedChanges);
        expect(meterAt(12)).toEqual({ numerator: 6, denominator: 8 });
        expect(readPersistedChanges()).toEqual(groupedChanges);
    });

    it('refuses a grouped add at beat 4 after a no-op setTimeSignature and beat-0 removal', async () => {
        seedProject(3, 4, [{ id: 'ts-0', beat: 0, numerator: 4, denominator: 4 }]);

        const result = await executeAppActionBatch(
            [
                { type: 'setTimeSignature', payload: { numerator: 4, denominator: 4 } },
                { type: 'removeTimeSignatureChange', payload: { beat: 0 } },
                { type: 'addTimeSignatureChange', payload: { beat: 4, numerator: 6, denominator: 8 } },
            ],
            { groupId: 'grouped-noop-set-mid-bar' }
        );

        expect(result.status).toBe('conflicted');
        if (result.status !== 'conflicted') {
            throw new Error('Expected the grouped add to conflict');
        }
        expect(result.reason).toContain('Beat 4 is not the start of a bar');

        expect(baseMeter()).toEqual({ numerator: 3, denominator: 4 });
        expect(liveChanges()).toEqual([{ id: 'ts-0', beat: 0, numerator: 4, denominator: 4 }]);
        expect(readPersistedChanges()).toEqual([{ id: 'ts-0', beat: 0, numerator: 4, denominator: 4 }]);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
    });

    it('commits a grouped add at beat 8 after a no-op setTimeSignature and beat-0 removal', async () => {
        seedProject(4, 4, [{ id: 'ts-0', beat: 0, numerator: 3, denominator: 4 }]);

        const result = await executeAppActionBatch(
            [
                { type: 'setTimeSignature', payload: { numerator: 3, denominator: 4 } },
                { type: 'removeTimeSignatureChange', payload: { beat: 0 } },
                { type: 'addTimeSignatureChange', payload: { beat: 8, numerator: 6, denominator: 8 } },
            ],
            { groupId: 'grouped-noop-set-bar-line' }
        );

        expect(result.status).toBe('committed');
        expect(baseMeter()).toEqual({ numerator: 4, denominator: 4 });
        expect(liveChanges()).toEqual([{ id: 'ts-8', beat: 8, numerator: 6, denominator: 8 }]);
        expect(meterAt(0)).toEqual({ numerator: 4, denominator: 4 });
        expect(meterAt(8)).toEqual({ numerator: 6, denominator: 8 });
        expect(readPersistedChanges()).toEqual([{ id: 'ts-8', beat: 8, numerator: 6, denominator: 8 }]);

        await undo();

        expect(baseMeter()).toEqual({ numerator: 4, denominator: 4 });
        expect(liveChanges()).toEqual([{ id: 'ts-0', beat: 0, numerator: 3, denominator: 4 }]);
        expect(meterAt(0)).toEqual({ numerator: 3, denominator: 4 });
        expect(readPersistedChanges()).toEqual([{ id: 'ts-0', beat: 0, numerator: 3, denominator: 4 }]);

        await redo();

        expect(baseMeter()).toEqual({ numerator: 4, denominator: 4 });
        expect(liveChanges()).toEqual([{ id: 'ts-8', beat: 8, numerator: 6, denominator: 8 }]);
    });

    it('records a grouped setLoopEnabled inverse against the aligned beat-0 meter and replays it', async () => {
        seedProject(4, 4, NEBULA_DRIFT_CHANGES);

        const result = await executeAppActionBatch(
            [
                { type: 'setTimeSignature', payload: { numerator: 3, denominator: 4 } },
                { type: 'setLoopEnabled', payload: { enabled: true } },
            ],
            { groupId: 'grouped-meter-enable-loop' }
        );

        expect(result.status).toBe('committed');
        expect(loopTriple()).toEqual({ loopStart: 0, loopEnd: 3, isLooping: true });
        expect(baseMeter()).toEqual({ numerator: 3, denominator: 4 });
        expect(liveChanges()).toEqual(ALIGNED_NEBULA_DRIFT_CHANGES);

        await undo();

        expect(loopTriple()).toEqual({ loopStart: 0, loopEnd: 0, isLooping: false });
        expect(baseMeter()).toEqual({ numerator: 4, denominator: 4 });
        expect(liveChanges()).toEqual(NEBULA_DRIFT_CHANGES);

        await redo();

        expect(loopTriple()).toEqual({ loopStart: 0, loopEnd: 3, isLooping: true });
        expect(baseMeter()).toEqual({ numerator: 3, denominator: 4 });
        expect(liveChanges()).toEqual(ALIGNED_NEBULA_DRIFT_CHANGES);
    });

    it('records a grouped toggleLoop inverse against the aligned beat-0 meter and replays it', async () => {
        seedProject(4, 4, NEBULA_DRIFT_CHANGES);

        const result = await executeAppActionBatch(
            [{ type: 'setTimeSignature', payload: { numerator: 3, denominator: 4 } }, { type: 'toggleLoop' }],
            { groupId: 'grouped-meter-toggle-loop' }
        );

        expect(result.status).toBe('committed');
        expect(loopTriple()).toEqual({ loopStart: 0, loopEnd: 3, isLooping: true });
        expect(baseMeter()).toEqual({ numerator: 3, denominator: 4 });
        expect(liveChanges()).toEqual(ALIGNED_NEBULA_DRIFT_CHANGES);

        await undo();

        expect(loopTriple()).toEqual({ loopStart: 0, loopEnd: 0, isLooping: false });
        expect(baseMeter()).toEqual({ numerator: 4, denominator: 4 });
        expect(liveChanges()).toEqual(NEBULA_DRIFT_CHANGES);

        await redo();

        expect(loopTriple()).toEqual({ loopStart: 0, loopEnd: 3, isLooping: true });
        expect(baseMeter()).toEqual({ numerator: 3, denominator: 4 });
        expect(liveChanges()).toEqual(ALIGNED_NEBULA_DRIFT_CHANGES);
    });
});
