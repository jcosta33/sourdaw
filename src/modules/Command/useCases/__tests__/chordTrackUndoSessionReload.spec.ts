import * as Automerge from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { getAudioRenderingHandlers } from '#/modules/AudioRendering/useCases';
import { getAutomationHandlers } from '#/modules/Automation/useCases';
import {
    captureDurableDocumentWitness,
    createCrdtDoc,
    getCrdtDoc,
    getDrumPreviewBranchHandlers,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { chordTrackStore, defaultChordTrackState, type ChordTrackState } from '#/modules/MIDI/stores';
import { getChordTrackHandlers, getMidiGrooveHandlers, getMidiNoteTransformHandlers } from '#/modules/MIDI/useCases';
import { getProjectHandlers } from '#/modules/Project/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { getYeastHandlers } from '#/modules/Yeast/useCases';
import { type AppAction } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { clearHandlerRegistry } from '../../stores/handlerRegistry';
import { undoStore } from '../../stores/undoStore';
import { clearUndoHistory } from '../clearUndoHistory';
import { executeAppAction } from '../executeAppAction';
import { reconcileSessionUndoForProject } from '../reconcileSessionUndoForProject';
import { redo } from '../redo';
import { registerProductionCommandHandlers } from '../registerProductionCommandHandlers';
import { stampSessionUndoWitness } from '../stampSessionUndoWitness';
import { undo } from '../undo';

/**
 * Every chord-lane edit keeps its undo entry in the session history a project reload restores:
 * undo restores the track the edit read and redo reapplies the track it wrote, each after a fresh
 * boot loads the saved document and history. An older entry stays reachable behind the edit.
 */

const UNDO_SESSION_KEY = 'sourdaw-undo-session';
const PROJECT_ID = 'chord-track-session-undo';
const CHORD_ID = 'chord-a';

const INITIAL_CHORD_TRACK: ChordTrackState = {
    enabled: true,
    events: [{ id: CHORD_ID, beat: 0, root: 0, quality: 'major', duration: 4 }],
};

function reconcile(): void {
    reconcileSessionUndoForProject({ projectId: PROJECT_ID, captureWitness: captureDurableDocumentWitness });
}

/** The handler set a boot registers; deferred, the saved history waits for its project to be installed. */
function registerProduction(deferSessionRestore = false): void {
    clearHandlerRegistry();
    registerProductionCommandHandlers(
        [
            getArrangementHandlers(),
            getAudioRenderingHandlers(),
            getAutomationHandlers(),
            getDrumPreviewBranchHandlers({ canMutateBranchMetadata: () => true }),
            getMidiNoteTransformHandlers(),
            getChordTrackHandlers(),
            getMidiGrooveHandlers(),
            getProjectHandlers(),
            getTransportHandlers(),
            getYeastHandlers(),
        ],
        { deferSessionRestore }
    );
}

function primeChordTrack(state: ChordTrackState = INITIAL_CHORD_TRACK): void {
    chordTrackStore.set(structuredClone(state));
    flushAutomergeStorageWrites();
    reconcile();
}

type SavedHistory = { past: unknown[]; future: unknown[] };

function isSavedHistory(value: unknown): value is SavedHistory {
    return isRecord(value) && Array.isArray(value.past) && Array.isArray(value.future);
}

function savedHistory(): SavedHistory {
    const value: unknown = JSON.parse(sessionStorage.getItem(UNDO_SESSION_KEY) ?? 'null');
    if (!isSavedHistory(value)) {
        throw new Error('Expected a saved undo history');
    }
    return value;
}

function typesOf(entries: readonly unknown[]): string[] {
    return entries.map((entry) => {
        const action = isRecord(entry) ? entry.action : undefined;
        return isRecord(action) && typeof action.type === 'string' ? action.type : 'unknown';
    });
}

function liveTypes(side: 'past' | 'future'): string[] {
    return (undoStore.value?.[side] ?? []).map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind));
}

/** A project reload: the saved document and history return into a fresh boot that restores the history. */
function reloadSavedProject(): SavedHistory {
    flushAutomergeStorageWrites();
    stampSessionUndoWitness();
    const history = savedHistory();
    const current = getCrdtDoc('root');
    if (!current) {
        throw new Error('Expected a project to save');
    }
    const saved = Automerge.save(current);
    removeCrdtDoc('root');
    clearUndoHistory();
    replaceCrdtDoc({ id: 'root', doc: Automerge.load(saved) });
    projectCrdtToStores({ resetProjections: true });
    registerProduction();
    reconcile();
    return history;
}

type ChordEditCase = {
    readonly type: 'moveChordEvent' | 'updateChordEvent' | 'removeChordEvent';
    readonly action: () => AppAction;
};

const CHORD_EDIT_CASES: readonly ChordEditCase[] = [
    {
        type: 'moveChordEvent',
        action: () => ({ type: 'moveChordEvent', payload: { eventId: CHORD_ID, beat: 8 } }),
    },
    {
        type: 'updateChordEvent',
        action: () => ({
            type: 'updateChordEvent',
            payload: { eventId: CHORD_ID, root: 5, quality: 'minor', duration: 2 },
        }),
    },
    {
        type: 'removeChordEvent',
        action: () => ({ type: 'removeChordEvent', payload: { eventId: CHORD_ID } }),
    },
];

describe('chord lane edit undo entries in the history a project reload restores', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('chord track session undo');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        clearUndoHistory();
        registerProduction();
        transportStore.set({ ...defaultTransportState, tempo: 120 });
    });

    afterEach(() => {
        clearHandlerRegistry();
        clearUndoHistory();
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        transportStore.set(defaultTransportState);
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        setTrackStoreState(defaultTrackState);
        chordTrackStore.set(defaultChordTrackState);
    });

    it.each(CHORD_EDIT_CASES)(
        'restores, undoes and redoes a saved $type entry across project reloads',
        async (candidate) => {
            primeChordTrack();
            await executeAppAction(candidate.action());
            const written = structuredClone(chordTrackStore.value);
            expect(written).not.toEqual(INITIAL_CHORD_TRACK);
            expect(liveTypes('past')).toEqual([candidate.type]);

            stampSessionUndoWitness();
            expect(typesOf(savedHistory().past)).toEqual([candidate.type]);

            reloadSavedProject();
            expect(liveTypes('past')).toEqual([candidate.type]);
            expect(chordTrackStore.value).toEqual(written);

            expect((await undo()).headConsumed).toBe(true);
            expect(chordTrackStore.value).toEqual(INITIAL_CHORD_TRACK);
            expect(liveTypes('future')).toEqual([candidate.type]);

            const afterUndo = reloadSavedProject();
            expect(typesOf(afterUndo.future)).toEqual([candidate.type]);
            expect(chordTrackStore.value).toEqual(INITIAL_CHORD_TRACK);

            await redo();
            expect(chordTrackStore.value).toEqual(written);
        }
    );

    it('keeps the add entry behind a saved chord move reachable after reload', async () => {
        primeChordTrack({ enabled: true, events: [] });
        await executeAppAction({
            type: 'addChordEvent',
            payload: { eventId: CHORD_ID, beat: 0, root: 0, quality: 'major', duration: 4 },
        });
        await executeAppAction({ type: 'moveChordEvent', payload: { eventId: CHORD_ID, beat: 8 } });
        expect(liveTypes('past')).toEqual(['addChordEvent', 'moveChordEvent']);

        stampSessionUndoWitness();
        expect(typesOf(savedHistory().past)).toEqual(['addChordEvent', 'moveChordEvent']);

        reloadSavedProject();
        expect(liveTypes('past')).toEqual(['addChordEvent', 'moveChordEvent']);

        expect((await undo()).headConsumed).toBe(true);
        expect(chordTrackStore.value?.events[0]?.beat).toBe(0);
        expect((await undo()).headConsumed).toBe(true);
        expect(chordTrackStore.value?.events).toEqual([]);
    });
});
