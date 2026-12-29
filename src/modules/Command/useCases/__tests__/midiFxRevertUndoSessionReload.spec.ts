import * as Automerge from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore, type Track } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { getAudioContext } from '#/modules/AudioEngine/useCases';
import { actionHistoryStore } from '#/modules/CrdtDocument/stores';
import {
    captureDurableDocumentWitness,
    clearActionHistory,
    createCrdtDoc,
    getCrdtDoc,
    markActionHistoryEntryReverted,
    projectCrdtToStores,
    recordActionHistoryEntries,
    recordActionHistoryEntry,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDoc,
    resetCrdtProjectAuthority,
    subscribeToPublishedActionHistory,
} from '#/modules/CrdtDocument/useCases';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';
import { isRecord } from '#/utils/structuralEquality';

import { clearHandlerRegistry } from '../../stores/handlerRegistry';
import { undoStore } from '../../stores/undoStore';
import { setActionHistoryMetadataPort } from '../actionHistoryMetadataPort';
import { clearUndoHistory } from '../clearUndoHistory';
import { executeAppAction } from '../executeAppAction';
import { reconcileSessionUndoForProject } from '../reconcileSessionUndoForProject';
import { redo } from '../redo';
import { registerProductionCommandHandlers } from '../registerProductionCommandHandlers';
import { resetActionReplayAuthority } from '../resetActionReplayAuthority';
import { revertAction } from '../revertAction';
import { stampSessionUndoWitness } from '../stampSessionUndoWitness';
import { syncActionReplayMetadata } from '../syncActionReplayMetadata';
import { undo } from '../undo';

const UNDO_SESSION_KEY = 'sourdaw-undo-session';
const PROJECT_ID = 'midi-fx-revert-session-undo-project';
const TRACK_ID = 'track-midi-fx';
const FX_ID = 'fx-arp';

type SeededMidiFx = Track['midiFx'][number];

const ARP_FX: SeededMidiFx = {
    id: FX_ID,
    name: 'Arpeggiator',
    type: 'arp',
    bypassed: false,
    parameterValues: {},
};

const TUNED_FX: SeededMidiFx = {
    id: FX_ID,
    name: 'Arpeggiator',
    type: 'arp',
    bypassed: true,
    parameterValues: { rate: 0.5 },
};

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function registerProduction(deferSessionRestore = false): void {
    clearHandlerRegistry();
    registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }), {
        deferSessionRestore,
    });
}

function reconcile(): void {
    reconcileSessionUndoForProject({ projectId: PROJECT_ID, captureWitness: captureDurableDocumentWitness });
}

function primeProject(midiFx: readonly SeededMidiFx[] = [ARP_FX]): void {
    const track = {
        ...createTrack({ name: 'Synth Lead', kind: 'midi', withoutDefaultDevice: true }),
        id: TRACK_ID,
        midiFx: structuredClone([...midiFx]),
    };
    trackStore.set({ tracks: [track], selectedTrackId: null });
    flushAutomergeStorageWrites();
    reconcile();
}

function savedSessionObject(): unknown {
    const raw = sessionStorage.getItem(UNDO_SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
}

function savedPastTypes(): string[] {
    const saved = savedSessionObject();
    if (!isRecord(saved) || !Array.isArray(saved.past)) {
        throw new Error('Expected a saved undo history');
    }
    return saved.past.map((entry: unknown) => {
        const action = isRecord(entry) ? entry.action : undefined;
        return isRecord(action) && typeof action.type === 'string' ? action.type : 'unknown';
    });
}

function pastTypes(): string[] {
    return (undoStore.value?.past ?? []).map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind));
}

function currentMidiFx(): Track['midiFx'] {
    return trackStore.value?.tracks.find((candidate) => candidate.id === TRACK_ID)?.midiFx ?? [];
}

function parameterPresent(): boolean {
    const fx = currentMidiFx().find((candidate) => candidate.id === FX_ID);
    return fx !== undefined && Object.hasOwn(fx.parameterValues, 'rate');
}

function parameterValue(): number | undefined {
    return currentMidiFx().find((candidate) => candidate.id === FX_ID)?.parameterValues.rate;
}

function reloadSavedProject(): string[] {
    flushAutomergeStorageWrites();
    stampSessionUndoWitness();
    const savedTypes = savedPastTypes();
    const current = getCrdtDoc('root');
    if (!current) {
        throw new Error('Expected a project to save');
    }
    const saved = Automerge.save(current);
    removeCrdtDoc('root');
    trackStore.set({ tracks: [], selectedTrackId: null });
    registerProduction(true);
    expect(undoStore.value).toMatchObject({ past: [], future: [] });
    replaceCrdtDoc({ id: 'root', doc: Automerge.load(saved) });
    projectCrdtToStores({ resetProjections: true });
    reconcile();
    return savedTypes;
}

async function revertRecorded(actionKind: string): Promise<void> {
    const entry = actionHistoryStore.value?.entries.find((item) => item.actionKind === actionKind);
    if (!entry) {
        throw new Error(`Expected ${actionKind} in action history`);
    }
    await expect(revertAction(entry.id)).resolves.toEqual({ status: 'executed' });
}

describe('MIDI FX revert undo entries across session reload', () => {
    let originalCreateStereoPanner: PropertyDescriptor | undefined;
    let audioContextRef: AudioContext | null = null;
    let unsubscribeFromHistory: () => void = () => undefined;

    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        fillAudioEngineToken();
        audioContextRef = getAudioContext();
        originalCreateStereoPanner = Object.getOwnPropertyDescriptor(audioContextRef, 'createStereoPanner');
        Object.defineProperty(audioContextRef, 'createStereoPanner', {
            value: () => ({
                pan: {
                    value: 0,
                    setValueAtTime: () => undefined,
                    linearRampToValueAtTime: () => undefined,
                    exponentialRampToValueAtTime: () => undefined,
                    setTargetAtTime: () => undefined,
                    cancelScheduledValues: () => undefined,
                },
                connect: (destination: unknown) => destination,
                disconnect: () => undefined,
            }),
            configurable: true,
        });
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('midi fx revert session undo');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        setNotificationEventBus(createEventBus<NotificationEvents>());
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: recordActionHistoryEntry,
            recordBatch: recordActionHistoryEntries,
            markReverted: markActionHistoryEntryReverted,
            clear: clearActionHistory,
        });
        unsubscribeFromHistory = subscribeToPublishedActionHistory({
            onHistory: syncActionReplayMetadata,
            onRootReplaced: resetActionReplayAuthority,
        });
        registerProduction();
    });

    afterEach(() => {
        unsubscribeFromHistory();
        unsubscribeFromHistory = () => undefined;
        clearActionHistory();
        clearHandlerRegistry();
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        trackStore.set({ tracks: [], selectedTrackId: null });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        if (audioContextRef) {
            if (originalCreateStereoPanner) {
                Object.defineProperty(audioContextRef, 'createStereoPanner', originalCreateStereoPanner);
            } else {
                Reflect.deleteProperty(audioContextRef, 'createStereoPanner');
            }
            audioContextRef = null;
        }
    });

    it('keeps a reverted first parameter edit in the saved undo history', async () => {
        primeProject();
        await executeAppAction({
            type: 'updateMidiFxParam',
            payload: { trackId: TRACK_ID, fxId: FX_ID, paramId: 'rate', value: 0.5 },
        });
        expect(parameterValue()).toBe(0.5);

        await revertRecorded('updateMidiFxParam');
        expect(parameterPresent()).toBe(false);
        expect(pastTypes()).toEqual(['updateMidiFxParam', 'updateMidiFxParam']);

        const savedTypes = reloadSavedProject();
        expect(savedTypes).toEqual(['updateMidiFxParam', 'updateMidiFxParam']);
        expect(pastTypes()).toEqual(['updateMidiFxParam', 'updateMidiFxParam']);
        expect(parameterPresent()).toBe(false);

        const saved = savedSessionObject();
        if (!isRecord(saved) || !Array.isArray(saved.past)) {
            throw new Error('Expected a saved undo history');
        }
        const reverted = saved.past[1];
        const revertedAction = isRecord(reverted) ? reverted.action : undefined;
        expect(revertedAction).toMatchObject({
            type: 'updateMidiFxParam',
            payload: {
                trackId: TRACK_ID,
                fxId: FX_ID,
                paramId: 'rate',
                value: 0.5,
                deleteParameter: true,
                expectedValue: 0.5,
                expectedValuePresent: true,
            },
        });

        await undo();
        expect(parameterValue()).toBe(0.5);
        await undo();
        expect(parameterPresent()).toBe(false);
        await redo();
        expect(parameterValue()).toBe(0.5);
        await redo();
        expect(parameterPresent()).toBe(false);
    });

    it('keeps a reverted MIDI FX removal in the saved undo history', async () => {
        primeProject([TUNED_FX]);
        await executeAppAction({ type: 'removeMidiFx', payload: { trackId: TRACK_ID, fxId: FX_ID } });
        expect(currentMidiFx()).toEqual([]);

        await revertRecorded('removeMidiFx');
        expect(currentMidiFx()).toEqual([TUNED_FX]);
        expect(pastTypes()).toEqual(['removeMidiFx', 'addMidiFx']);

        const savedTypes = reloadSavedProject();
        expect(savedTypes).toEqual(['removeMidiFx', 'addMidiFx']);
        expect(pastTypes()).toEqual(['removeMidiFx', 'addMidiFx']);
        expect(currentMidiFx()).toEqual([TUNED_FX]);

        const saved = savedSessionObject();
        if (!isRecord(saved) || !Array.isArray(saved.past)) {
            throw new Error('Expected a saved undo history');
        }
        const reverted = saved.past[1];
        const revertedAction = isRecord(reverted) ? reverted.action : undefined;
        expect(revertedAction).toMatchObject({
            type: 'addMidiFx',
            payload: {
                trackId: TRACK_ID,
                fxId: FX_ID,
                fxType: TUNED_FX.type,
                expectedMidiFxIds: [],
                restore: { fx: TUNED_FX, atIndex: 0 },
            },
        });

        await undo();
        expect(currentMidiFx()).toEqual([]);
        await redo();
        expect(currentMidiFx()).toEqual([TUNED_FX]);
    });
});
