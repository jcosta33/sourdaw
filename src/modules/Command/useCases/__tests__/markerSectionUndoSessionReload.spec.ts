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
import { markerStore, trackStore } from '#/modules/Arrangement/stores';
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
import { type AppAction } from '#/utils/handlerContract';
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
const PROJECT_ID = 'marker-section-session-undo-project';
const TRACK_ID = 'track-vocal';
const ORIGINAL_TRACK_NAME = 'Lead Vocal';
const RENAMED_TRACK_NAME = 'Verse Vocal';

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

type ArrangementSection = NonNullable<typeof markerStore.value>['sections'][number];

const INTRO: ArrangementSection = { id: 's1', name: 'Intro', color: '#111111', startBeat: 0, endBeat: 16 };
const VERSE: ArrangementSection = { id: 's2', name: 'Verse', color: '#222222', startBeat: 20, endBeat: 32 };
const CHORUS: ArrangementSection = { id: 's3', name: 'Chorus', color: '#333333', startBeat: 32, endBeat: 48 };

function registerProduction(deferSessionRestore = false): void {
    clearHandlerRegistry();
    registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }), {
        deferSessionRestore,
    });
}

function reconcile(): void {
    reconcileSessionUndoForProject({ projectId: PROJECT_ID, captureWitness: captureDurableDocumentWitness });
}

function primeProject(sections: readonly ArrangementSection[] = [], markers = markerStore.value?.markers ?? []): void {
    const track = {
        ...createTrack({ name: ORIGINAL_TRACK_NAME, kind: 'audio', withoutDefaultDevice: true }),
        id: TRACK_ID,
    };
    trackStore.set({ tracks: [track], selectedTrackId: null });
    markerStore.set({ markers: structuredClone([...markers]), sections: structuredClone([...sections]) });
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

function trackName(): string | undefined {
    return trackStore.value?.tracks.find((track) => track.id === TRACK_ID)?.name;
}

function markerBeat(id: string): number | undefined {
    return markerStore.value?.markers.find((marker) => marker.id === id)?.beat;
}

function sectionSnapshot(): ArrangementSection[] {
    return structuredClone(markerStore.value?.sections ?? []);
}

function reloadSavedProject(rewrite?: (saved: unknown) => unknown): string[] {
    flushAutomergeStorageWrites();
    stampSessionUndoWitness();
    if (rewrite) {
        const raw = sessionStorage.getItem(UNDO_SESSION_KEY);
        if (raw) {
            const parsed: unknown = JSON.parse(raw);
            sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(rewrite(parsed)));
        }
    }
    const savedTypes = savedPastTypes();
    const current = getCrdtDoc('root');
    if (!current) {
        throw new Error('Expected a project to save');
    }
    const saved = Automerge.save(current);
    removeCrdtDoc('root');
    markerStore.set({ markers: [], sections: [] });
    registerProduction(true);
    expect(undoStore.value).toMatchObject({ past: [], future: [] });
    replaceCrdtDoc({ id: 'root', doc: Automerge.load(saved) });
    projectCrdtToStores({ resetProjections: true });
    reconcile();
    return savedTypes;
}

function renameVocal(): Promise<void> {
    return executeAppAction({ type: 'renameTrack', payload: { trackId: TRACK_ID, name: RENAMED_TRACK_NAME } }).then(
        () => undefined
    );
}

async function revertRecorded(actionKind: string): Promise<void> {
    const entry = actionHistoryStore.value?.entries.find((item) => item.actionKind === actionKind);
    if (!entry) {
        throw new Error(`Expected ${actionKind} in action history`);
    }
    await expect(revertAction(entry.id)).resolves.toEqual({ status: 'executed' });
}

describe('marker and section undo entries across session reload', () => {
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
        resetCrdtProjectAuthority('marker section session undo');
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
        markerStore.set({ markers: [], sections: [] });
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

    it.each([
        { name: 'fractional beat', initialBeat: 2.5, targetBeat: 10.25, expectedBeat: 10.25 },
        { name: 'clamped negative beat', initialBeat: 3.75, targetBeat: -5, expectedBeat: 0 },
    ])(
        'keeps renameTrack and moveMarker ($name) across reload, undo and redo',
        async ({ initialBeat, targetBeat, expectedBeat }) => {
            primeProject([], [{ id: 'm1', name: 'Drop', beat: initialBeat, color: '#ff0000' }]);
            await renameVocal();
            await executeAppAction({ type: 'moveMarker', payload: { markerId: 'm1', beat: targetBeat } });
            expect(markerBeat('m1')).toBe(expectedBeat);

            const savedTypes = reloadSavedProject();
            expect(savedTypes).toEqual(['renameTrack', 'moveMarker']);
            expect(pastTypes()).toEqual(['renameTrack', 'moveMarker']);
            expect(markerBeat('m1')).toBe(expectedBeat);

            await undo();
            expect(markerBeat('m1')).toBe(initialBeat);
            expect(trackName()).toBe(RENAMED_TRACK_NAME);

            await undo();
            expect(trackName()).toBe(ORIGINAL_TRACK_NAME);
            expect(pastTypes()).toEqual([]);

            await redo();
            expect(trackName()).toBe(RENAMED_TRACK_NAME);

            await redo();
            expect(markerBeat('m1')).toBe(expectedBeat);
        }
    );

    it.each([
        { name: 'fractional start beat', targetStart: 8.5, expectedStart: 8.5, expectedEnd: 16.25 },
        { name: 'clamped negative start beat', targetStart: -4, expectedStart: 0, expectedEnd: 7.75 },
    ])(
        'keeps renameTrack and moveSection ($name) across reload, undo and redo',
        async ({ targetStart, expectedStart, expectedEnd }) => {
            const initial: ArrangementSection = {
                id: 's1',
                name: 'Verse',
                color: '#00aa00',
                startBeat: 2.5,
                endBeat: 10.25,
            };
            primeProject([initial]);
            await renameVocal();
            await executeAppAction({ type: 'moveSection', payload: { sectionId: 's1', startBeat: targetStart } });
            expect(sectionSnapshot()).toEqual([{ ...initial, startBeat: expectedStart, endBeat: expectedEnd }]);

            const savedTypes = reloadSavedProject();
            expect(savedTypes).toEqual(['renameTrack', 'moveSection']);
            expect(pastTypes()).toEqual(['renameTrack', 'moveSection']);

            await undo();
            expect(sectionSnapshot()).toEqual([initial]);
            expect(trackName()).toBe(RENAMED_TRACK_NAME);

            await undo();
            expect(trackName()).toBe(ORIGINAL_TRACK_NAME);
            expect(pastTypes()).toEqual([]);

            await redo();
            expect(trackName()).toBe(RENAMED_TRACK_NAME);

            await redo();
            expect(sectionSnapshot()).toEqual([{ ...initial, startBeat: expectedStart, endBeat: expectedEnd }]);
        }
    );

    it.each([
        {
            name: 'fractional span',
            initial: { id: 's1', name: 'Verse', color: '#00aa00', startBeat: 2.5, endBeat: 10.25 },
            startBeat: 4,
            endBeat: 20,
            expected: { startBeat: 4, endBeat: 20 },
        },
        {
            name: 'short pre-existing section',
            initial: { id: 's1', name: 'Sting', color: '#aa0000', startBeat: 4, endBeat: 6 },
            startBeat: 4,
            endBeat: 12,
            expected: { startBeat: 4, endBeat: 12 },
        },
    ])(
        'keeps renameTrack and resizeSection ($name) across reload, undo and redo',
        async ({ initial, startBeat, endBeat, expected }) => {
            primeProject([initial]);
            await renameVocal();
            await executeAppAction({ type: 'resizeSection', payload: { sectionId: initial.id, startBeat, endBeat } });
            const resized = sectionSnapshot();
            expect(resized).toEqual([{ ...initial, ...expected }]);

            const savedTypes = reloadSavedProject();
            expect(savedTypes).toEqual(['renameTrack', 'resizeSection']);
            expect(pastTypes()).toEqual(['renameTrack', 'resizeSection']);

            await undo();
            expect(sectionSnapshot()).toEqual([initial]);
            expect(trackName()).toBe(RENAMED_TRACK_NAME);

            await undo();
            expect(trackName()).toBe(ORIGINAL_TRACK_NAME);

            await redo();
            expect(trackName()).toBe(RENAMED_TRACK_NAME);

            await redo();
            expect(sectionSnapshot()).toEqual(resized);
        }
    );

    it.each([
        {
            name: 'right across a gap',
            sections: [INTRO, VERSE],
            sectionId: 's1',
            direction: 'right' as const,
        },
        {
            name: 'left across a gap',
            sections: [INTRO, VERSE],
            sectionId: 's2',
            direction: 'left' as const,
        },
        {
            name: 'left with three sections',
            sections: [INTRO, VERSE, CHORUS],
            sectionId: 's3',
            direction: 'left' as const,
        },
    ])(
        'keeps renameTrack and reorderSection ($name) across reload, undo and redo',
        async ({ sections, sectionId, direction }) => {
            primeProject(sections);
            await renameVocal();
            await executeAppAction({ type: 'reorderSection', payload: { sectionId, direction } });
            const reordered = sectionSnapshot();
            expect(reordered).not.toEqual(sections);

            const savedTypes = reloadSavedProject();
            expect(savedTypes).toEqual(['renameTrack', 'reorderSection']);
            expect(pastTypes()).toEqual(['renameTrack', 'reorderSection']);

            await undo();
            expect(sectionSnapshot()).toEqual(sections);
            expect(trackName()).toBe(RENAMED_TRACK_NAME);

            await undo();
            expect(trackName()).toBe(ORIGINAL_TRACK_NAME);

            await redo();
            expect(trackName()).toBe(RENAMED_TRACK_NAME);

            await redo();
            expect(sectionSnapshot()).toEqual(reordered);
        }
    );

    it.each([
        {
            name: 'resizeSection revert',
            setupAction: { type: 'resizeSection' as const, payload: { sectionId: 's1', startBeat: 4, endBeat: 12 } },
            actionKind: 'resizeSection',
            sections: [INTRO, VERSE],
        },
        {
            name: 'reorderSection revert',
            setupAction: { type: 'reorderSection' as const, payload: { sectionId: 's1', direction: 'right' as const } },
            actionKind: 'reorderSection',
            sections: [INTRO, VERSE],
        },
    ])(
        'keeps Action History $name (forward restoreSectionBeats) across reload, undo and redo',
        async ({ setupAction, actionKind, sections }) => {
            primeProject(sections);
            await executeAppAction(setupAction);
            const afterEdit = sectionSnapshot();
            await revertRecorded(actionKind);
            expect(sectionSnapshot()).toEqual(sections);

            const savedTypes = reloadSavedProject();
            expect(savedTypes).toEqual([actionKind, 'restoreSectionBeats']);
            expect(pastTypes()).toEqual([actionKind, 'restoreSectionBeats']);

            await undo();
            expect(sectionSnapshot()).toEqual(afterEdit);

            await redo();
            expect(sectionSnapshot()).toEqual(sections);
        }
    );

    it.each<{
        name: string;
        sections?: readonly ArrangementSection[];
        markers?: Array<{ id: string; name: string; beat: number; color: string }>;
        action: AppAction;
        expectedForward: string;
        setupRevert?: boolean;
        tamper: (entry: Record<string, unknown>) => Record<string, unknown>;
    }>([
        {
            name: 'moveMarker with mismatched redo beat',
            markers: [{ id: 'm1', name: 'Drop', beat: 2, color: '#ff0000' }],
            action: { type: 'moveMarker', payload: { markerId: 'm1', beat: 10 } },
            expectedForward: 'moveMarker',
            tamper: (entry) => ({
                ...entry,
                redoAction: { type: 'moveMarker', payload: { markerId: 'm1', beat: 11, expectedBeat: 2 } },
            }),
        },
        {
            name: 'moveSection with missing expectedStartBeat',
            sections: [INTRO],
            action: { type: 'moveSection', payload: { sectionId: 's1', startBeat: 8 } },
            expectedForward: 'moveSection',
            tamper: (entry) => ({
                ...entry,
                inverseAction: { type: 'moveSection', payload: { sectionId: 's1', startBeat: 0 } },
            }),
        },
        {
            name: 'resizeSection with mismatched expectedEndBeat in guarded inverse restoreSectionBeats',
            sections: [INTRO],
            action: { type: 'resizeSection', payload: { sectionId: 's1', startBeat: 4, endBeat: 12 } },
            expectedForward: 'resizeSection',
            tamper: (entry) => ({
                ...entry,
                inverseAction: {
                    type: 'restoreSectionBeats',
                    payload: {
                        sections: [
                            {
                                sectionId: 's1',
                                startBeat: 0,
                                endBeat: 16,
                                index: 0,
                                expectedStartBeat: 4,
                                expectedEndBeat: 15,
                            },
                        ],
                    },
                },
            }),
        },
        {
            name: 'reorderSection with wrong neighbor id',
            sections: [INTRO, VERSE],
            action: { type: 'reorderSection', payload: { sectionId: 's1', direction: 'right' } },
            expectedForward: 'reorderSection',
            tamper: (entry) => {
                const inv = isRecord(entry.inverseAction) ? entry.inverseAction : {};
                const payload = isRecord(inv.payload) ? inv.payload : {};
                const list = Array.isArray(payload.sections) ? payload.sections : [];
                const second = isRecord(list[1]) ? { ...list[1], sectionId: 's-forged' } : list[1];
                return { ...entry, inverseAction: { ...inv, payload: { sections: [list[0], second] } } };
            },
        },
        {
            name: 'restoreSectionBeats with tampered expectedEndBeat',
            sections: [INTRO, VERSE],
            action: { type: 'resizeSection', payload: { sectionId: 's1', startBeat: 4, endBeat: 12 } },
            expectedForward: 'restoreSectionBeats',
            setupRevert: true,
            tamper: (entry) => {
                const inv = isRecord(entry.inverseAction) ? entry.inverseAction : {};
                const payload = isRecord(inv.payload) ? inv.payload : {};
                const list = Array.isArray(payload.sections) ? payload.sections : [];
                const first = isRecord(list[0]) ? { ...list[0], expectedEndBeat: 999 } : list[0];
                return { ...entry, inverseAction: { ...inv, payload: { sections: [first] } } };
            },
        },
    ])(
        'refuses tampered $name session entry on hydration without corrupting project state',
        async ({ sections = [], markers = [], action, expectedForward, setupRevert, tamper }) => {
            primeProject(sections, markers);
            await renameVocal();
            await executeAppAction(action);
            if (setupRevert) {
                await revertRecorded(action.type);
            }
            const beforeReloadSections = sectionSnapshot();
            const beforeReloadMarkers = structuredClone(markerStore.value?.markers ?? []);
            const originalColor = trackStore.value?.tracks.find((track) => track.id === TRACK_ID)?.color;
            await executeAppAction({ type: 'setTrackColor', payload: { trackId: TRACK_ID, color: '#00ff00' } });

            const expectedBefore = ['renameTrack', expectedForward, 'setTrackColor'];
            if (setupRevert) {
                expectedBefore.splice(1, 0, action.type);
            }
            expect(pastTypes()).toEqual(expectedBefore);
            expect(savedPastTypes()).toEqual(expectedBefore);

            const targetIndex = setupRevert ? 2 : 1;
            reloadSavedProject((saved) => {
                if (!isRecord(saved) || !Array.isArray(saved.past)) {
                    return saved;
                }
                const tamperedPast = saved.past.map((entry, index) => {
                    if (index === targetIndex && isRecord(entry)) {
                        return tamper(entry);
                    }
                    return entry;
                });
                return { ...saved, past: tamperedPast };
            });

            expect(pastTypes()).toEqual(['setTrackColor']);
            expect(sectionSnapshot()).toEqual(beforeReloadSections);
            expect(markerStore.value?.markers).toEqual(beforeReloadMarkers);

            await undo();
            expect(trackStore.value?.tracks.find((track) => track.id === TRACK_ID)?.color).toBe(originalColor);
            expect(pastTypes()).toEqual([]);
            expect(sectionSnapshot()).toEqual(beforeReloadSections);
            expect(markerStore.value?.markers).toEqual(beforeReloadMarkers);
        }
    );
});
