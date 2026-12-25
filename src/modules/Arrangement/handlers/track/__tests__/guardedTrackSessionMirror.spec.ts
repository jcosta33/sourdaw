import * as Automerge from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { initInputMonitoringProjectAccess } from '#/app/initInputMonitoringProjectAccess';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { getAudioRenderingHandlers } from '#/modules/AudioRendering/useCases';
import { getAutomationHandlers } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, macroStore, undoHistoryStore } from '#/modules/Command/stores';
import {
    executeAppAction,
    reconcileSessionUndoForProject,
    registerProductionCommandHandlers,
    setActionHistoryMetadataPort,
    stampSessionUndoWitness,
    undo,
} from '#/modules/Command/useCases';
import {
    captureDurableDocumentWitness,
    createCrdtDoc,
    getCrdtDoc,
    getDrumPreviewBranchHandlers,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDocInLineage,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import { getChordTrackHandlers, getMidiGrooveHandlers, getMidiNoteTransformHandlers } from '#/modules/MIDI/useCases';
import { getProjectHandlers } from '#/modules/Project/useCases';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { getYeastHandlers } from '#/modules/Yeast/useCases';
import { type AppAction } from '#/utils/handlerContract';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Track } from '../../../models/Track';
import { trackStore } from '../../../stores/trackStore';
import { setDeviceStateCopiers } from '../../../useCases/device/deviceStateCopiers';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    setTrackGain: vi.fn(),
    setTrackMute: vi.fn(),
    setTrackSoloGate: vi.fn(),
}));

const UNDO_SESSION_KEY = 'sourdaw-undo-session';
const PROJECT_ID = 'guarded-track-mirror-project';
const TRACK_ID = 'track-a';
const OTHER_TRACK_ID = 'track-b';
const FOLDER_ID = 'folder-a';
const MASTER_ID = 'master';

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

let stopProjectionBridge: () => void = () => undefined;

function hydrateProductionContracts(): void {
    clearHandlerRegistry();
    registerProductionCommandHandlers([
        getArrangementHandlers(),
        getAudioRenderingHandlers(),
        getAutomationHandlers(),
        getDrumPreviewBranchHandlers({ canMutateBranchMetadata: () => true }),
        getChordTrackHandlers(),
        getMidiNoteTransformHandlers(),
        getMidiGrooveHandlers(),
        getProjectHandlers(),
        getTransportHandlers(),
        getYeastHandlers(),
    ]);
}

function reloadWithPersistedEntry(entry: Record<string, unknown>): void {
    flushAutomergeStorageWrites();
    stampSessionUndoWitness();
    const current = getCrdtDoc('root');
    if (!current) {
        throw new Error('Expected live project document');
    }
    const witness = captureDurableDocumentWitness();
    const saved = Automerge.load(Automerge.save(current));
    sessionStorage.setItem(
        UNDO_SESSION_KEY,
        JSON.stringify({
            past: [
                {
                    id: 'tampered-entry',
                    kind: 'action',
                    label: 'Saved edit',
                    timestamp: 1,
                    source: 'manual',
                    actionOperationVersion: 1,
                    inverseActionOperationVersion: 1,
                    redoActionOperationVersion: 1,
                    ...entry,
                },
            ],
            future: [],
            projectId: PROJECT_ID,
            witness,
        })
    );
    replaceCrdtDocInLineage({ id: 'root', doc: saved });
    projectCrdtToStores({ resetProjections: true });
    hydrateProductionContracts();
    reconcileSessionUndoForProject({ projectId: PROJECT_ID, captureWitness: captureDurableDocumentWitness });
}

function reloadKeepingCurrentMirror(): void {
    flushAutomergeStorageWrites();
    stampSessionUndoWitness();
    const current = getCrdtDoc('root');
    if (!current) {
        throw new Error('Expected live project document');
    }
    const saved = Automerge.load(Automerge.save(current));
    replaceCrdtDocInLineage({ id: 'root', doc: saved });
    projectCrdtToStores({ resetProjections: true });
    hydrateProductionContracts();
    reconcileSessionUndoForProject({ projectId: PROJECT_ID, captureWitness: captureDurableDocumentWitness });
}

function findTrack(id: string): Track {
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === id);
    if (!track) {
        throw new Error(`Expected track "${id}"`);
    }
    return track;
}

function readPersistedPastLength(raw: string | null): number {
    expect(raw).not.toBeNull();
    const parsed: unknown = JSON.parse(raw!);
    if (typeof parsed !== 'object' || parsed === null || !('past' in parsed) || !Array.isArray(parsed.past)) {
        throw new Error('Expected persisted undo mirror with a past array');
    }
    return parsed.past.length;
}

function indexOfTrack(id: string): number {
    return trackStore.value?.tracks.findIndex((candidate) => candidate.id === id) ?? -1;
}

type TrackMirrorCase = {
    readonly name: string;
    readonly targetTrackId: string;
    readonly forbidForwardGuard: boolean;
    readonly forward: AppAction;
    readonly guardedForward?: AppAction;
    readonly inverse: AppAction;
    readonly unguardedInverse?: Record<string, unknown>;
    readonly redo: AppAction;
    readonly unguardedRedo?: Record<string, unknown>;
    readonly crossTrackInverse: AppAction;
    readonly crossTrackRedo: AppAction;
    readonly mismatchedExpectedInverse: AppAction;
    readonly mismatchedExpectedRedo: AppAction;
    readonly applyNewerEdit: () => void;
    readonly applyDivergedEdit?: () => void;
    readonly readValue: () => unknown;
    readonly expectedInitial: unknown;
    readonly expectedAfterForward: unknown;
    readonly expectedAfterNewer: unknown;
    readonly expectedAfterDiverged?: unknown;
};

const TRACK_MIRROR_CASES: readonly TrackMirrorCase[] = [
    {
        name: 'setTrackNotes (control)',
        targetTrackId: TRACK_ID,
        forbidForwardGuard: true,
        forward: { type: 'setTrackNotes', payload: { trackId: TRACK_ID, notes: 'edited' } },
        guardedForward: {
            type: 'setTrackNotes',
            payload: { trackId: TRACK_ID, notes: 'edited', expectedNotes: 'initial' },
        },
        inverse: { type: 'setTrackNotes', payload: { trackId: TRACK_ID, notes: 'initial', expectedNotes: 'edited' } },
        unguardedInverse: { type: 'setTrackNotes', payload: { trackId: TRACK_ID, notes: 'initial' } },
        redo: { type: 'setTrackNotes', payload: { trackId: TRACK_ID, notes: 'edited', expectedNotes: 'initial' } },
        unguardedRedo: { type: 'setTrackNotes', payload: { trackId: TRACK_ID, notes: 'edited' } },
        crossTrackInverse: {
            type: 'setTrackNotes',
            payload: { trackId: OTHER_TRACK_ID, notes: 'initial', expectedNotes: 'edited' },
        },
        crossTrackRedo: {
            type: 'setTrackNotes',
            payload: { trackId: OTHER_TRACK_ID, notes: 'edited', expectedNotes: 'initial' },
        },
        mismatchedExpectedInverse: {
            type: 'setTrackNotes',
            payload: { trackId: TRACK_ID, notes: 'initial', expectedNotes: 'wrong' },
        },
        mismatchedExpectedRedo: {
            type: 'setTrackNotes',
            payload: { trackId: TRACK_ID, notes: 'edited', expectedNotes: 'wrong' },
        },
        applyNewerEdit: () => {
            trackStore.set({
                ...trackStore.value!,
                tracks: trackStore.value!.tracks.map((track) =>
                    track.id === TRACK_ID ? { ...track, notes: 'newer' } : track
                ),
            });
        },
        readValue: () => findTrack(TRACK_ID).notes,
        expectedInitial: 'initial',
        expectedAfterForward: 'edited',
        expectedAfterNewer: 'newer',
    },
    {
        name: 'hideTrack',
        targetTrackId: TRACK_ID,
        forbidForwardGuard: true,
        forward: { type: 'hideTrack', payload: { trackId: TRACK_ID, hidden: true } },
        guardedForward: { type: 'hideTrack', payload: { trackId: TRACK_ID, hidden: true, expectedHidden: false } },
        inverse: { type: 'hideTrack', payload: { trackId: TRACK_ID, hidden: false, expectedHidden: true } },
        unguardedInverse: { type: 'hideTrack', payload: { trackId: TRACK_ID, hidden: false } },
        redo: { type: 'hideTrack', payload: { trackId: TRACK_ID, hidden: true, expectedHidden: false } },
        unguardedRedo: { type: 'hideTrack', payload: { trackId: TRACK_ID, hidden: true } },
        crossTrackInverse: {
            type: 'hideTrack',
            payload: { trackId: OTHER_TRACK_ID, hidden: false, expectedHidden: true },
        },
        crossTrackRedo: {
            type: 'hideTrack',
            payload: { trackId: OTHER_TRACK_ID, hidden: true, expectedHidden: false },
        },
        mismatchedExpectedInverse: {
            type: 'hideTrack',
            payload: { trackId: TRACK_ID, hidden: false, expectedHidden: false },
        },
        mismatchedExpectedRedo: {
            type: 'hideTrack',
            payload: { trackId: TRACK_ID, hidden: true, expectedHidden: true },
        },
        applyNewerEdit: () => {
            trackStore.set({
                ...trackStore.value!,
                tracks: trackStore.value!.tracks.map((track) =>
                    track.id === TRACK_ID ? { ...track, hidden: true } : track
                ),
            });
        },
        applyDivergedEdit: () => {
            trackStore.set({
                ...trackStore.value!,
                tracks: trackStore.value!.tracks.map((track) =>
                    track.id === TRACK_ID ? { ...track, hidden: false } : track
                ),
            });
        },
        readValue: () => findTrack(TRACK_ID).hidden,
        expectedInitial: false,
        expectedAfterForward: true,
        expectedAfterNewer: true,
        expectedAfterDiverged: false,
    },
    {
        name: 'foldTrack',
        targetTrackId: FOLDER_ID,
        forbidForwardGuard: true,
        forward: { type: 'foldTrack', payload: { trackId: FOLDER_ID, folded: true } },
        guardedForward: { type: 'foldTrack', payload: { trackId: FOLDER_ID, folded: true, expectedFolded: false } },
        inverse: { type: 'foldTrack', payload: { trackId: FOLDER_ID, folded: false, expectedFolded: true } },
        unguardedInverse: { type: 'foldTrack', payload: { trackId: FOLDER_ID, folded: false } },
        redo: { type: 'foldTrack', payload: { trackId: FOLDER_ID, folded: true, expectedFolded: false } },
        unguardedRedo: { type: 'foldTrack', payload: { trackId: FOLDER_ID, folded: true } },
        crossTrackInverse: {
            type: 'foldTrack',
            payload: { trackId: OTHER_TRACK_ID, folded: false, expectedFolded: true },
        },
        crossTrackRedo: {
            type: 'foldTrack',
            payload: { trackId: OTHER_TRACK_ID, folded: true, expectedFolded: false },
        },
        mismatchedExpectedInverse: {
            type: 'foldTrack',
            payload: { trackId: FOLDER_ID, folded: false, expectedFolded: false },
        },
        mismatchedExpectedRedo: {
            type: 'foldTrack',
            payload: { trackId: FOLDER_ID, folded: true, expectedFolded: true },
        },
        applyNewerEdit: () => {
            trackStore.set({
                ...trackStore.value!,
                tracks: trackStore.value!.tracks.map((track) =>
                    track.id === FOLDER_ID ? { ...track, collapsed: true } : track
                ),
            });
        },
        applyDivergedEdit: () => {
            trackStore.set({
                ...trackStore.value!,
                tracks: trackStore.value!.tracks.map((track) =>
                    track.id === FOLDER_ID ? { ...track, collapsed: false } : track
                ),
            });
        },
        readValue: () => findTrack(FOLDER_ID).collapsed,
        expectedInitial: false,
        expectedAfterForward: true,
        expectedAfterNewer: true,
        expectedAfterDiverged: false,
    },
    {
        name: 'setTrackHeight',
        targetTrackId: TRACK_ID,
        forbidForwardGuard: true,
        forward: { type: 'setTrackHeight', payload: { trackId: TRACK_ID, height: 140 } },
        guardedForward: { type: 'setTrackHeight', payload: { trackId: TRACK_ID, height: 140, expectedHeight: 80 } },
        inverse: { type: 'setTrackHeight', payload: { trackId: TRACK_ID, height: 80, expectedHeight: 140 } },
        unguardedInverse: { type: 'setTrackHeight', payload: { trackId: TRACK_ID, height: 80 } },
        redo: { type: 'setTrackHeight', payload: { trackId: TRACK_ID, height: 140, expectedHeight: 80 } },
        unguardedRedo: { type: 'setTrackHeight', payload: { trackId: TRACK_ID, height: 140 } },
        crossTrackInverse: {
            type: 'setTrackHeight',
            payload: { trackId: OTHER_TRACK_ID, height: 80, expectedHeight: 140 },
        },
        crossTrackRedo: {
            type: 'setTrackHeight',
            payload: { trackId: OTHER_TRACK_ID, height: 140, expectedHeight: 80 },
        },
        mismatchedExpectedInverse: {
            type: 'setTrackHeight',
            payload: { trackId: TRACK_ID, height: 80, expectedHeight: 100 },
        },
        mismatchedExpectedRedo: {
            type: 'setTrackHeight',
            payload: { trackId: TRACK_ID, height: 140, expectedHeight: 100 },
        },
        applyNewerEdit: () => {
            trackStore.set({
                ...trackStore.value!,
                tracks: trackStore.value!.tracks.map((track) =>
                    track.id === TRACK_ID ? { ...track, height: 220 } : track
                ),
            });
        },
        readValue: () => findTrack(TRACK_ID).height,
        expectedInitial: 80,
        expectedAfterForward: 140,
        expectedAfterNewer: 220,
    },
    {
        name: 'setTrackColor',
        targetTrackId: TRACK_ID,
        forbidForwardGuard: false,
        forward: { type: 'setTrackColor', payload: { trackId: TRACK_ID, color: '#00ff00' } },
        guardedForward: {
            type: 'setTrackColor',
            payload: { trackId: TRACK_ID, color: '#00ff00', expectedColor: '#111111' },
        },
        inverse: { type: 'setTrackColor', payload: { trackId: TRACK_ID, color: '#111111', expectedColor: '#00ff00' } },
        unguardedInverse: { type: 'setTrackColor', payload: { trackId: TRACK_ID, color: '#111111' } },
        redo: { type: 'setTrackColor', payload: { trackId: TRACK_ID, color: '#00ff00', expectedColor: '#111111' } },
        unguardedRedo: { type: 'setTrackColor', payload: { trackId: TRACK_ID, color: '#00ff00' } },
        crossTrackInverse: {
            type: 'setTrackColor',
            payload: { trackId: OTHER_TRACK_ID, color: '#111111', expectedColor: '#00ff00' },
        },
        crossTrackRedo: {
            type: 'setTrackColor',
            payload: { trackId: OTHER_TRACK_ID, color: '#00ff00', expectedColor: '#111111' },
        },
        mismatchedExpectedInverse: {
            type: 'setTrackColor',
            payload: { trackId: TRACK_ID, color: '#111111', expectedColor: '#ff0000' },
        },
        mismatchedExpectedRedo: {
            type: 'setTrackColor',
            payload: { trackId: TRACK_ID, color: '#00ff00', expectedColor: '#ff0000' },
        },
        applyNewerEdit: () => {
            trackStore.set({
                ...trackStore.value!,
                tracks: trackStore.value!.tracks.map((track) =>
                    track.id === TRACK_ID ? { ...track, color: '#0000ff' } : track
                ),
            });
        },
        readValue: () => findTrack(TRACK_ID).color,
        expectedInitial: '#111111',
        expectedAfterForward: '#00ff00',
        expectedAfterNewer: '#0000ff',
    },
    {
        name: 'setTrackOutput',
        targetTrackId: TRACK_ID,
        forbidForwardGuard: false,
        forward: { type: 'setTrackOutput', payload: { trackId: TRACK_ID, outputId: 'hw_out' } },
        guardedForward: {
            type: 'setTrackOutput',
            payload: { trackId: TRACK_ID, outputId: 'hw_out', expectedOutputId: 'master' },
        },
        inverse: {
            type: 'setTrackOutput',
            payload: { trackId: TRACK_ID, outputId: 'master', expectedOutputId: 'hw_out' },
        },
        unguardedInverse: { type: 'setTrackOutput', payload: { trackId: TRACK_ID, outputId: 'master' } },
        redo: {
            type: 'setTrackOutput',
            payload: { trackId: TRACK_ID, outputId: 'hw_out', expectedOutputId: 'master' },
        },
        unguardedRedo: { type: 'setTrackOutput', payload: { trackId: TRACK_ID, outputId: 'hw_out' } },
        crossTrackInverse: {
            type: 'setTrackOutput',
            payload: { trackId: OTHER_TRACK_ID, outputId: 'master', expectedOutputId: 'hw_out' },
        },
        crossTrackRedo: {
            type: 'setTrackOutput',
            payload: { trackId: OTHER_TRACK_ID, outputId: 'hw_out', expectedOutputId: 'master' },
        },
        mismatchedExpectedInverse: {
            type: 'setTrackOutput',
            payload: { trackId: TRACK_ID, outputId: 'master', expectedOutputId: 'bus-other' },
        },
        mismatchedExpectedRedo: {
            type: 'setTrackOutput',
            payload: { trackId: TRACK_ID, outputId: 'hw_out', expectedOutputId: 'bus-other' },
        },
        applyNewerEdit: () => {
            trackStore.set({
                ...trackStore.value!,
                tracks: trackStore.value!.tracks.map((track) =>
                    track.id === TRACK_ID ? { ...track, outputId: 'bus-newer' } : track
                ),
            });
        },
        readValue: () => findTrack(TRACK_ID).outputId,
        expectedInitial: 'master',
        expectedAfterForward: 'hw_out',
        expectedAfterNewer: 'bus-newer',
    },
    {
        name: 'setAutomationMode',
        targetTrackId: TRACK_ID,
        forbidForwardGuard: false,
        forward: { type: 'setAutomationMode', payload: { trackId: TRACK_ID, mode: 'touch' } },
        guardedForward: {
            type: 'setAutomationMode',
            payload: { trackId: TRACK_ID, mode: 'touch', expectedMode: 'read' },
        },
        inverse: { type: 'setAutomationMode', payload: { trackId: TRACK_ID, mode: 'read', expectedMode: 'touch' } },
        unguardedInverse: { type: 'setAutomationMode', payload: { trackId: TRACK_ID, mode: 'read' } },
        redo: { type: 'setAutomationMode', payload: { trackId: TRACK_ID, mode: 'touch', expectedMode: 'read' } },
        unguardedRedo: { type: 'setAutomationMode', payload: { trackId: TRACK_ID, mode: 'touch' } },
        crossTrackInverse: {
            type: 'setAutomationMode',
            payload: { trackId: OTHER_TRACK_ID, mode: 'read', expectedMode: 'touch' },
        },
        crossTrackRedo: {
            type: 'setAutomationMode',
            payload: { trackId: OTHER_TRACK_ID, mode: 'touch', expectedMode: 'read' },
        },
        mismatchedExpectedInverse: {
            type: 'setAutomationMode',
            payload: { trackId: TRACK_ID, mode: 'read', expectedMode: 'latch' },
        },
        mismatchedExpectedRedo: {
            type: 'setAutomationMode',
            payload: { trackId: TRACK_ID, mode: 'touch', expectedMode: 'latch' },
        },
        applyNewerEdit: () => {
            trackStore.set({
                ...trackStore.value!,
                tracks: trackStore.value!.tracks.map((track) =>
                    track.id === TRACK_ID ? { ...track, automationMode: 'write' } : track
                ),
            });
        },
        readValue: () => findTrack(TRACK_ID).automationMode,
        expectedInitial: 'read',
        expectedAfterForward: 'touch',
        expectedAfterNewer: 'write',
    },
    {
        name: 'renameTrack',
        targetTrackId: TRACK_ID,
        forbidForwardGuard: false,
        forward: { type: 'renameTrack', payload: { trackId: TRACK_ID, name: 'Renamed' } },
        guardedForward: { type: 'renameTrack', payload: { trackId: TRACK_ID, name: 'Renamed', expectedName: 'Lead' } },
        inverse: { type: 'renameTrack', payload: { trackId: TRACK_ID, name: 'Lead', expectedName: 'Renamed' } },
        unguardedInverse: { type: 'renameTrack', payload: { trackId: TRACK_ID, name: 'Lead' } },
        redo: { type: 'renameTrack', payload: { trackId: TRACK_ID, name: 'Renamed', expectedName: 'Lead' } },
        unguardedRedo: { type: 'renameTrack', payload: { trackId: TRACK_ID, name: 'Renamed' } },
        crossTrackInverse: {
            type: 'renameTrack',
            payload: { trackId: OTHER_TRACK_ID, name: 'Lead', expectedName: 'Renamed' },
        },
        crossTrackRedo: {
            type: 'renameTrack',
            payload: { trackId: OTHER_TRACK_ID, name: 'Renamed', expectedName: 'Lead' },
        },
        mismatchedExpectedInverse: {
            type: 'renameTrack',
            payload: { trackId: TRACK_ID, name: 'Lead', expectedName: 'Wrong' },
        },
        mismatchedExpectedRedo: {
            type: 'renameTrack',
            payload: { trackId: TRACK_ID, name: 'Renamed', expectedName: 'Wrong' },
        },
        applyNewerEdit: () => {
            trackStore.set({
                ...trackStore.value!,
                tracks: trackStore.value!.tracks.map((track) =>
                    track.id === TRACK_ID ? { ...track, name: 'Newer' } : track
                ),
            });
        },
        readValue: () => findTrack(TRACK_ID).name,
        expectedInitial: 'Lead',
        expectedAfterForward: 'Renamed',
        expectedAfterNewer: 'Newer',
    },
    {
        name: 'reorderTrack',
        targetTrackId: TRACK_ID,
        forbidForwardGuard: false,
        forward: { type: 'reorderTrack', payload: { trackId: TRACK_ID, newIndex: 2 } },
        guardedForward: { type: 'reorderTrack', payload: { trackId: TRACK_ID, newIndex: 2, expectedIndex: 0 } },
        inverse: { type: 'reorderTrack', payload: { trackId: TRACK_ID, newIndex: 0, expectedIndex: 2 } },
        unguardedInverse: { type: 'reorderTrack', payload: { trackId: TRACK_ID, newIndex: 0 } },
        redo: { type: 'reorderTrack', payload: { trackId: TRACK_ID, newIndex: 2, expectedIndex: 0 } },
        unguardedRedo: { type: 'reorderTrack', payload: { trackId: TRACK_ID, newIndex: 2 } },
        crossTrackInverse: {
            type: 'reorderTrack',
            payload: { trackId: OTHER_TRACK_ID, newIndex: 0, expectedIndex: 2 },
        },
        crossTrackRedo: {
            type: 'reorderTrack',
            payload: { trackId: OTHER_TRACK_ID, newIndex: 2, expectedIndex: 0 },
        },
        mismatchedExpectedInverse: {
            type: 'reorderTrack',
            payload: { trackId: TRACK_ID, newIndex: 0, expectedIndex: 1 },
        },
        mismatchedExpectedRedo: {
            type: 'reorderTrack',
            payload: { trackId: TRACK_ID, newIndex: 2, expectedIndex: 1 },
        },
        applyNewerEdit: () => {
            const tracks = [...trackStore.value!.tracks];
            const currentIndex = tracks.findIndex((track) => track.id === TRACK_ID);
            const [moved] = tracks.splice(currentIndex, 1);
            tracks.splice(1, 0, moved!);
            trackStore.set({ ...trackStore.value!, tracks });
        },
        readValue: () => indexOfTrack(TRACK_ID),
        expectedInitial: 0,
        expectedAfterForward: 2,
        expectedAfterNewer: 1,
    },
    {
        name: 'muteTrack',
        targetTrackId: TRACK_ID,
        forbidForwardGuard: false,
        forward: { type: 'muteTrack', payload: { trackId: TRACK_ID, muted: true, expectedMuted: false } },
        inverse: { type: 'muteTrack', payload: { trackId: TRACK_ID, muted: false, expectedMuted: true } },
        redo: { type: 'muteTrack', payload: { trackId: TRACK_ID, muted: true, expectedMuted: false } },
        crossTrackInverse: {
            type: 'muteTrack',
            payload: { trackId: OTHER_TRACK_ID, muted: false, expectedMuted: true },
        },
        crossTrackRedo: {
            type: 'muteTrack',
            payload: { trackId: OTHER_TRACK_ID, muted: true, expectedMuted: false },
        },
        mismatchedExpectedInverse: {
            type: 'muteTrack',
            payload: { trackId: TRACK_ID, muted: false, expectedMuted: false },
        },
        mismatchedExpectedRedo: {
            type: 'muteTrack',
            payload: { trackId: TRACK_ID, muted: true, expectedMuted: true },
        },
        applyNewerEdit: () => {
            trackStore.set({
                ...trackStore.value!,
                tracks: trackStore.value!.tracks.map((track) =>
                    track.id === TRACK_ID ? { ...track, muted: true } : track
                ),
            });
        },
        applyDivergedEdit: () => {
            trackStore.set({
                ...trackStore.value!,
                tracks: trackStore.value!.tracks.map((track) =>
                    track.id === TRACK_ID ? { ...track, muted: false } : track
                ),
            });
        },
        readValue: () => findTrack(TRACK_ID).muted,
        expectedInitial: false,
        expectedAfterForward: true,
        expectedAfterNewer: true,
        expectedAfterDiverged: false,
    },
];

describe('guarded track session mirror hydration and undo', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        setDeviceStateCopiers({});
        Container.clear();
        fillAudioEngineToken();
        initInputMonitoringProjectAccess();
        setNotificationEventBus(createEventBus<NotificationEvents>());
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('guarded track session mirror');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        clearHandlerRegistry();
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: TRACK_ID,
                    name: 'Lead',
                    kind: 'audio',
                    notes: 'initial',
                    hidden: false,
                    height: 80,
                    color: '#111111',
                    outputId: 'master',
                    automationMode: 'read',
                    muted: false,
                }),
                TrackDummy.create({
                    id: OTHER_TRACK_ID,
                    name: 'Bass',
                    kind: 'audio',
                    notes: 'other',
                    hidden: false,
                    height: 80,
                    color: '#222222',
                    outputId: 'master',
                    automationMode: 'read',
                    muted: false,
                }),
                TrackDummy.create({
                    id: FOLDER_ID,
                    name: 'Drums',
                    kind: 'folder',
                    collapsed: false,
                }),
                TrackDummy.create({
                    id: MASTER_ID,
                    name: 'Master',
                    kind: 'master',
                    hidden: false,
                }),
            ],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
        stopProjectionBridge = setupProjectionBridge();
        projectCrdtToStores();
        hydrateProductionContracts();
        reconcileSessionUndoForProject({ projectId: PROJECT_ID, captureWitness: captureDurableDocumentWitness });
    });

    afterEach(() => {
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' }),
            clear: () => undefined,
        });
        stopProjectionBridge();
        stopProjectionBridge = () => undefined;
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        Container.clear();
    });

    describe.each(TRACK_MIRROR_CASES)('$name', (testCase) => {
        it('keeps a describe-produced entry across reload, undoes when live state matches, and conflicts when diverged', async () => {
            await executeAppAction(testCase.forward, { source: 'manual' });
            expect(testCase.readValue()).toBe(testCase.expectedAfterForward);
            await vi.waitFor(() => {
                expect(readPersistedPastLength(sessionStorage.getItem(UNDO_SESSION_KEY))).toBe(1);
            });

            reloadKeepingCurrentMirror();
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expect((await undo({ stepOverConflicts: false })).headConsumed).toBe(true);
            expect(testCase.readValue()).toBe(testCase.expectedInitial);

            await executeAppAction(testCase.forward, { source: 'manual' });
            await vi.waitFor(() => {
                expect(readPersistedPastLength(sessionStorage.getItem(UNDO_SESSION_KEY))).toBe(1);
            });
            (testCase.applyDivergedEdit ?? testCase.applyNewerEdit)();
            reloadKeepingCurrentMirror();
            expect(testCase.readValue()).toBe(testCase.expectedAfterDiverged ?? testCase.expectedAfterNewer);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expect((await undo({ stepOverConflicts: false })).headConsumed).toBe(false);
            expect(testCase.readValue()).toBe(testCase.expectedAfterDiverged ?? testCase.expectedAfterNewer);
        });

        const unguardedEntries = [
            ...(testCase.unguardedInverse
                ? [
                      {
                          label: 'drops an unguarded legacy inverse on hydrate so newer edits survive undo',
                          entry: {
                              action: testCase.forward,
                              inverseAction: testCase.unguardedInverse,
                              redoAction: testCase.redo,
                          },
                      },
                  ]
                : []),
            ...(testCase.unguardedRedo
                ? [
                      {
                          label: 'drops an unguarded legacy redo on hydrate so newer edits survive undo',
                          entry: {
                              action: testCase.forward,
                              inverseAction: testCase.inverse,
                              redoAction: testCase.unguardedRedo,
                          },
                      },
                  ]
                : []),
        ];

        for (const { label, entry } of unguardedEntries) {
            it(label, async () => {
                testCase.applyNewerEdit();
                reloadWithPersistedEntry(entry);
                expect(testCase.readValue()).toBe(testCase.expectedAfterNewer);
                expect(undoHistoryStore.value?.past).toHaveLength(0);
                expect((await undo({ stepOverConflicts: false })).headConsumed).toBe(false);
                expect(testCase.readValue()).toBe(testCase.expectedAfterNewer);
            });
        }

        it('drops cross-track and mismatched-guard entries on hydrate', async () => {
            testCase.applyNewerEdit();
            const badEntries = [
                { action: testCase.forward, inverseAction: testCase.crossTrackInverse, redoAction: testCase.redo },
                { action: testCase.forward, inverseAction: testCase.inverse, redoAction: testCase.crossTrackRedo },
                {
                    action: testCase.forward,
                    inverseAction: testCase.mismatchedExpectedInverse,
                    redoAction: testCase.redo,
                },
                {
                    action: testCase.forward,
                    inverseAction: testCase.inverse,
                    redoAction: testCase.mismatchedExpectedRedo,
                },
            ];
            for (const entry of badEntries) {
                reloadWithPersistedEntry(entry);
                expect(testCase.readValue()).toBe(testCase.expectedAfterNewer);
                expect(undoHistoryStore.value?.past).toHaveLength(0);
                expect((await undo({ stepOverConflicts: false })).headConsumed).toBe(false);
                expect(testCase.readValue()).toBe(testCase.expectedAfterNewer);
            }
        });

        if (testCase.guardedForward) {
            it(
                testCase.forbidForwardGuard
                    ? 'drops a guarded forward entry on hydrate'
                    : 'accepts a guarded forward entry on hydrate',
                () => {
                    reloadWithPersistedEntry({
                        action: testCase.guardedForward,
                        inverseAction: testCase.inverse,
                        redoAction: testCase.redo,
                    });
                    expect(undoHistoryStore.value?.past).toHaveLength(testCase.forbidForwardGuard ? 0 : 1);
                }
            );
        }
    });

    it('drops hideTrack master-hide and foldTrack non-folder entries on hydrate', () => {
        reloadWithPersistedEntry({
            action: { type: 'hideTrack', payload: { trackId: MASTER_ID, hidden: true } },
            inverseAction: { type: 'hideTrack', payload: { trackId: MASTER_ID, hidden: false, expectedHidden: true } },
            redoAction: { type: 'hideTrack', payload: { trackId: MASTER_ID, hidden: true, expectedHidden: false } },
        });
        expect(undoHistoryStore.value?.past).toHaveLength(0);

        reloadWithPersistedEntry({
            action: { type: 'foldTrack', payload: { trackId: TRACK_ID, folded: true } },
            inverseAction: { type: 'foldTrack', payload: { trackId: TRACK_ID, folded: false, expectedFolded: true } },
            redoAction: { type: 'foldTrack', payload: { trackId: TRACK_ID, folded: true, expectedFolded: false } },
        });
        expect(undoHistoryStore.value?.past).toHaveLength(0);
    });
});
