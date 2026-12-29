import * as Automerge from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { getAudioContext } from '#/modules/AudioEngine/useCases';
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
import { getChordTrackHandlers, getMidiGrooveHandlers, getMidiNoteTransformHandlers } from '#/modules/MIDI/useCases';
import { getProjectHandlers } from '#/modules/Project/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { getYeastHandlers } from '#/modules/Yeast/useCases';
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
import { clearUndoHistory } from '../clearUndoHistory';
import { executeAppAction } from '../executeAppAction';
import { reconcileSessionUndoForProject } from '../reconcileSessionUndoForProject';
import { redo } from '../redo';
import { registerProductionCommandHandlers } from '../registerProductionCommandHandlers';
import { stampSessionUndoWitness } from '../stampSessionUndoWitness';
import { undo } from '../undo';

const UNDO_SESSION_KEY = 'sourdaw-undo-session';
const PROJECT_ID = 'loop-solosafe-session-undo-project';
const TRACK_ID = 'track-vocal';

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

function patchTransportState(patch: Partial<typeof defaultTransportState>): void {
    const baseTransport = transportStore.value ?? defaultTransportState;
    transportStore.set({ ...baseTransport, ...patch });
}

function primeProject(): void {
    const track = {
        ...createTrack({ name: 'Lead Vocal', kind: 'audio', withoutDefaultDevice: true }),
        id: TRACK_ID,
        soloSafe: false,
    };
    trackStore.set({ tracks: [track], selectedTrackId: null });
    transportStore.set({ ...defaultTransportState, loopStart: 0, loopEnd: 0, isLooping: false });
}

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

function reconcile(): void {
    reconcileSessionUndoForProject({ projectId: PROJECT_ID, captureWitness: captureDurableDocumentWitness });
}

function savedSessionObject(): unknown {
    const raw = sessionStorage.getItem(UNDO_SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
}

function savedPastEntries(): unknown[] {
    const saved = savedSessionObject();
    if (!isRecord(saved) || !Array.isArray(saved.past)) {
        throw new Error('Expected a saved undo history');
    }
    return saved.past;
}

function savedPastTypes(): string[] {
    return savedPastEntries().map((entry: unknown) => {
        const action = isRecord(entry) ? entry.action : undefined;
        return isRecord(action) && typeof action.type === 'string' ? action.type : 'unknown';
    });
}

function reloadSavedProject(rewrite?: (saved: unknown) => unknown): string[] {
    flushAutomergeStorageWrites();
    stampSessionUndoWitness();
    if (rewrite) {
        const raw = sessionStorage.getItem(UNDO_SESSION_KEY);
        if (raw) {
            const parsed: unknown = JSON.parse(raw);
            const rewritten = rewrite(parsed);
            sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(rewritten));
        }
    }
    const savedTypes = savedPastTypes();
    const current = getCrdtDoc('root');
    if (!current) {
        throw new Error('Expected a project to save');
    }
    const saved = Automerge.save(current);
    removeCrdtDoc('root');
    transportStore.set(defaultTransportState);
    registerProduction(true);
    expect(undoStore.value).toMatchObject({ past: [], future: [] });
    replaceCrdtDoc({ id: 'root', doc: Automerge.load(saved) });
    projectCrdtToStores({ resetProjections: true });
    reconcile();
    return savedTypes;
}

function pastTypes(): string[] {
    return (undoStore.value?.past ?? []).map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind));
}

function futureTypes(): string[] {
    return (undoStore.value?.future ?? []).map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind));
}

function vocalColor(): string | undefined {
    return trackStore.value?.tracks.find((track) => track.id === TRACK_ID)?.color;
}

function getSoloSafe(): boolean | undefined {
    return trackStore.value?.tracks.find((track) => track.id === TRACK_ID)?.soloSafe;
}

describe('loop and soloSafe undo entries in session reload', () => {
    let originalCreateStereoPanner: PropertyDescriptor | undefined;
    let audioContextRef: AudioContext | null = null;
    let notifications: ReturnType<typeof createEventBus<NotificationEvents>>;
    let warnings: NotifyPayload[];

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
        resetCrdtProjectAuthority('loop solosafe session undo');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        notifications = createEventBus<NotificationEvents>();
        warnings = [];
        notifications.on('ui.notify', (payload) => {
            warnings.push(payload);
        });
        setNotificationEventBus(notifications);
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        clearUndoHistory();
        registerProduction();
    });

    afterEach(() => {
        clearHandlerRegistry();
        clearUndoHistory();
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        transportStore.set(defaultTransportState);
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

    type ReloadUndoRow = {
        name: string;
        initialState:
            | { kind: 'transport'; loopStart: number; loopEnd: number; isLooping: boolean }
            | { kind: 'track'; soloSafe: boolean };
        action: AppAction;
        forward: string;
        checkState: () => Record<string, unknown>;
        expectedInitial: Record<string, unknown>;
        expectedChanged: Record<string, unknown>;
    };

    type TamperRow = {
        name: string;
        initialTransport: { loopStart: number; loopEnd: number; isLooping: boolean } | undefined;
        action: AppAction;
        expectedForward: string;
        tamper: (entry: Record<string, unknown>) => Record<string, unknown>;
    };

    it.each<ReloadUndoRow>([
        {
            name: 'setLoopRegion from empty',
            initialState: { kind: 'transport', loopStart: 0, loopEnd: 0, isLooping: false },
            action: { type: 'setLoopRegion', payload: { startBeat: 4, endBeat: 12 } },
            forward: 'setLoopRegion',
            checkState: () => ({
                loopStart: transportStore.value?.loopStart,
                loopEnd: transportStore.value?.loopEnd,
                isLooping: transportStore.value?.isLooping,
            }),
            expectedInitial: { loopStart: 0, loopEnd: 0, isLooping: false },
            expectedChanged: { loopStart: 4, loopEnd: 12, isLooping: false },
        },
        {
            name: 'setLoopRegion preserving isLooping',
            initialState: { kind: 'transport', loopStart: 2, loopEnd: 6, isLooping: true },
            action: { type: 'setLoopRegion', payload: { startBeat: 8, endBeat: 16 } },
            forward: 'setLoopRegion',
            checkState: () => ({
                loopStart: transportStore.value?.loopStart,
                loopEnd: transportStore.value?.loopEnd,
                isLooping: transportStore.value?.isLooping,
            }),
            expectedInitial: { loopStart: 2, loopEnd: 6, isLooping: true },
            expectedChanged: { loopStart: 8, loopEnd: 16, isLooping: true },
        },
        {
            name: 'setLoopRegion equal beats clearing active isLooping',
            initialState: { kind: 'transport', loopStart: 4, loopEnd: 12, isLooping: true },
            action: { type: 'setLoopRegion', payload: { startBeat: 8, endBeat: 8 } },
            forward: 'setLoopRegion',
            checkState: () => ({
                loopStart: transportStore.value?.loopStart,
                loopEnd: transportStore.value?.loopEnd,
                isLooping: transportStore.value?.isLooping,
            }),
            expectedInitial: { loopStart: 4, loopEnd: 12, isLooping: true },
            expectedChanged: { loopStart: 8, loopEnd: 8, isLooping: false },
        },
        {
            name: 'setLoopRegion both-negative beats clearing active isLooping',
            initialState: { kind: 'transport', loopStart: 4, loopEnd: 12, isLooping: true },
            action: { type: 'setLoopRegion', payload: { startBeat: -8, endBeat: -4 } },
            forward: 'setLoopRegion',
            checkState: () => ({
                loopStart: transportStore.value?.loopStart,
                loopEnd: transportStore.value?.loopEnd,
                isLooping: transportStore.value?.isLooping,
            }),
            expectedInitial: { loopStart: 4, loopEnd: 12, isLooping: true },
            expectedChanged: { loopStart: 0, loopEnd: 0, isLooping: false },
        },
        {
            name: 'setLoopEnabled on empty region',
            initialState: { kind: 'transport', loopStart: 0, loopEnd: 0, isLooping: false },
            action: { type: 'setLoopEnabled', payload: { enabled: true } },
            forward: 'setLoopEnabled',
            checkState: () => ({
                loopStart: transportStore.value?.loopStart,
                loopEnd: transportStore.value?.loopEnd,
                isLooping: transportStore.value?.isLooping,
            }),
            expectedInitial: { loopStart: 0, loopEnd: 0, isLooping: false },
            expectedChanged: { loopStart: 0, loopEnd: 4, isLooping: true },
        },
        {
            name: 'toggleLoop from empty',
            initialState: { kind: 'transport', loopStart: 0, loopEnd: 0, isLooping: false },
            action: { type: 'toggleLoop', payload: undefined },
            forward: 'toggleLoop',
            checkState: () => ({
                loopStart: transportStore.value?.loopStart,
                loopEnd: transportStore.value?.loopEnd,
                isLooping: transportStore.value?.isLooping,
            }),
            expectedInitial: { loopStart: 0, loopEnd: 0, isLooping: false },
            expectedChanged: { loopStart: 0, loopEnd: 4, isLooping: true },
        },
        {
            name: 'toggleLoop from active looping',
            initialState: { kind: 'transport', loopStart: 4, loopEnd: 12, isLooping: true },
            action: { type: 'toggleLoop', payload: undefined },
            forward: 'toggleLoop',
            checkState: () => ({
                loopStart: transportStore.value?.loopStart,
                loopEnd: transportStore.value?.loopEnd,
                isLooping: transportStore.value?.isLooping,
            }),
            expectedInitial: { loopStart: 4, loopEnd: 12, isLooping: true },
            expectedChanged: { loopStart: 4, loopEnd: 12, isLooping: false },
        },
        {
            name: 'setSoloSafe false to true',
            initialState: { kind: 'track', soloSafe: false },
            action: { type: 'setSoloSafe', payload: { trackId: TRACK_ID, soloSafe: true } },
            forward: 'setSoloSafe',
            checkState: () => ({ soloSafe: getSoloSafe() }),
            expectedInitial: { soloSafe: false },
            expectedChanged: { soloSafe: true },
        },
        {
            name: 'setSoloSafe true to false',
            initialState: { kind: 'track', soloSafe: true },
            action: { type: 'setSoloSafe', payload: { trackId: TRACK_ID, soloSafe: false } },
            forward: 'setSoloSafe',
            checkState: () => ({ soloSafe: getSoloSafe() }),
            expectedInitial: { soloSafe: true },
            expectedChanged: { soloSafe: false },
        },
        {
            name: 'toggleSoloSafe false to true',
            initialState: { kind: 'track', soloSafe: false },
            action: { type: 'toggleSoloSafe', payload: { trackId: TRACK_ID } },
            forward: 'toggleSoloSafe',
            checkState: () => ({ soloSafe: getSoloSafe() }),
            expectedInitial: { soloSafe: false },
            expectedChanged: { soloSafe: true },
        },
    ])(
        'restores, undoes and redoes $name behind an older edit',
        async ({ initialState, action, forward, checkState, expectedInitial, expectedChanged }) => {
            primeProject();
            if (initialState.kind === 'transport') {
                patchTransportState({
                    loopStart: initialState.loopStart,
                    loopEnd: initialState.loopEnd,
                    isLooping: initialState.isLooping,
                });
            } else {
                const tracks = trackStore.value?.tracks ?? [];
                trackStore.set({
                    tracks: tracks.map((t) => (t.id === TRACK_ID ? { ...t, soloSafe: initialState.soloSafe } : t)),
                    selectedTrackId: null,
                });
            }
            flushAutomergeStorageWrites();
            reconcile();
            const originalColor = vocalColor();

            await executeAppAction({ type: 'setTrackColor', payload: { trackId: TRACK_ID, color: '#ff5500' } });
            const clonedAction: AppAction = structuredClone(action);
            await executeAppAction(clonedAction);
            expect(checkState()).toEqual(expectedChanged);

            const savedTypes = reloadSavedProject();
            expect(savedTypes).toEqual(['setTrackColor', forward]);
            expect(pastTypes()).toEqual(['setTrackColor', forward]);
            expect(checkState()).toEqual(expectedChanged);

            await undo();
            expect(checkState()).toEqual(expectedInitial);
            expect(vocalColor()).toBe('#ff5500');
            await redo();
            expect(checkState()).toEqual(expectedChanged);
            await undo();
            expect(checkState()).toEqual(expectedInitial);

            await undo();
            expect(vocalColor()).toBe(originalColor);
            expect(pastTypes()).toEqual([]);
        }
    );

    it.each<TamperRow>([
        {
            name: 'setLoopRegion with invalid bounds',
            initialTransport: undefined,
            action: { type: 'setLoopRegion', payload: { startBeat: 4, endBeat: 12 } },
            expectedForward: 'setLoopRegion',
            tamper: (entry) => ({
                ...entry,
                inverseAction: {
                    type: 'restoreLoopRegion',
                    payload: {
                        expected: { loopStart: 4, loopEnd: 12, isLooping: false },
                        replacement: { loopStart: 12, loopEnd: 4, isLooping: false },
                    },
                },
            }),
        },
        {
            name: 'setLoopEnabled with false carrying restoreLoopRegion',
            initialTransport: { loopStart: 0, loopEnd: 4, isLooping: true },
            action: { type: 'setLoopEnabled', payload: { enabled: false } },
            expectedForward: 'setLoopEnabled',
            tamper: (entry) => ({
                ...entry,
                inverseAction: {
                    type: 'restoreLoopRegion',
                    payload: {
                        expected: { loopStart: 0, loopEnd: 4, isLooping: true },
                        replacement: { loopStart: 0, loopEnd: 0, isLooping: false },
                    },
                },
            }),
        },
        {
            name: 'setSoloSafe with expected === replacement',
            initialTransport: undefined,
            action: { type: 'setSoloSafe', payload: { trackId: TRACK_ID, soloSafe: true } },
            expectedForward: 'setSoloSafe',
            tamper: (entry) => ({
                ...entry,
                inverseAction: {
                    type: 'restoreSoloSafe',
                    payload: { trackId: TRACK_ID, expected: true, replacement: true },
                },
            }),
        },
    ])(
        'drops tampered $name session entry and older entries behind it on reload',
        async ({ initialTransport, action, expectedForward, tamper }) => {
            primeProject();
            if (initialTransport) {
                patchTransportState(initialTransport);
            }
            flushAutomergeStorageWrites();
            reconcile();

            await executeAppAction({ type: 'setTrackColor', payload: { trackId: TRACK_ID, color: '#ff5500' } });
            const clonedAction: AppAction = structuredClone(action);
            await executeAppAction(clonedAction);
            await executeAppAction({ type: 'setTrackColor', payload: { trackId: TRACK_ID, color: '#0000ff' } });

            expect(pastTypes()).toEqual(['setTrackColor', expectedForward, 'setTrackColor']);
            expect(savedPastTypes()).toEqual(['setTrackColor', expectedForward, 'setTrackColor']);

            reloadSavedProject((saved) => {
                if (!isRecord(saved) || !Array.isArray(saved.past)) {
                    return saved;
                }
                const tamperedPast = saved.past.map((e, index) => {
                    if (index === 1 && isRecord(e)) {
                        return tamper(e);
                    }
                    return e;
                });
                return {
                    ...saved,
                    projectId: saved.projectId,
                    witness: saved.witness,
                    past: tamperedPast,
                };
            });

            expect(pastTypes()).toEqual(['setTrackColor']);
        }
    );

    it('keeps a peer-reverted soloSafe conflict head retryable on undo and steps over to undo the older track-color edit', async () => {
        primeProject();
        flushAutomergeStorageWrites();
        reconcile();
        const originalColor = vocalColor();
        if (originalColor === undefined) {
            throw new Error('Expected the vocal track color');
        }
        expect(originalColor).not.toBe('#ff5500');

        await executeAppAction({ type: 'setTrackColor', payload: { trackId: TRACK_ID, color: '#ff5500' } });
        await executeAppAction({ type: 'setSoloSafe', payload: { trackId: TRACK_ID, soloSafe: true } });

        const savedTypes = reloadSavedProject();
        expect(savedTypes).toEqual(['setTrackColor', 'setSoloSafe']);
        expect(pastTypes()).toEqual(['setTrackColor', 'setSoloSafe']);
        expect(getSoloSafe()).toBe(true);

        // Simulate a collaborator reverting soloSafe back to false (matching replacement).
        const tracks = trackStore.value?.tracks ?? [];
        trackStore.set({
            tracks: tracks.map((t) => (t.id === TRACK_ID ? { ...t, soloSafe: false } : t)),
            selectedTrackId: null,
        });
        flushAutomergeStorageWrites();

        const result = await undo();
        expect(result.headConsumed).toBe(false);
        expect(getSoloSafe()).toBe(false);
        expect(vocalColor()).toBe(originalColor);
        expect(pastTypes()).toEqual(['setSoloSafe']);
        expect(futureTypes()).toEqual(['setTrackColor']);
        await notifications.waitForIdle();
        expect(warnings).toEqual([
            { message: 'Cannot undo "Enable solo safe": project state has changed', level: 'warning' },
            {
                message: 'Skipped "Enable solo safe": project state has changed; undid "Set track color"',
                level: 'warning',
            },
        ]);

        // Put soloSafe back to the state the retained head expects and retry.
        const tracksAfter = trackStore.value?.tracks ?? [];
        trackStore.set({
            tracks: tracksAfter.map((t) => (t.id === TRACK_ID ? { ...t, soloSafe: true } : t)),
            selectedTrackId: null,
        });
        flushAutomergeStorageWrites();
        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(getSoloSafe()).toBe(false);
        expect(vocalColor()).toBe(originalColor);
        expect(pastTypes()).toEqual([]);
        expect(futureTypes()).toEqual(['setSoloSafe', 'setTrackColor']);
        await notifications.waitForIdle();
        expect(warnings).toHaveLength(2);
    });

    it('keeps a peer-reverted loop-region conflict head retryable on undo and steps over to undo the older track-color edit', async () => {
        primeProject();
        flushAutomergeStorageWrites();
        reconcile();
        const originalColor = vocalColor();
        if (originalColor === undefined) {
            throw new Error('Expected the vocal track color');
        }
        expect(originalColor).not.toBe('#ff5500');

        await executeAppAction({ type: 'setTrackColor', payload: { trackId: TRACK_ID, color: '#ff5500' } });
        await executeAppAction({ type: 'setLoopRegion', payload: { startBeat: 4, endBeat: 12 } });

        const savedTypes = reloadSavedProject();
        expect(savedTypes).toEqual(['setTrackColor', 'setLoopRegion']);
        expect(pastTypes()).toEqual(['setTrackColor', 'setLoopRegion']);
        expect(transportStore.value).toMatchObject({ loopStart: 4, loopEnd: 12, isLooping: false });

        // Simulate a collaborator reverting transport back to { loopStart: 0, loopEnd: 0, isLooping: false }.
        patchTransportState({ loopStart: 0, loopEnd: 0, isLooping: false });
        flushAutomergeStorageWrites();

        const result = await undo();
        expect(result.headConsumed).toBe(false);
        expect(transportStore.value).toMatchObject({ loopStart: 0, loopEnd: 0, isLooping: false });
        expect(vocalColor()).toBe(originalColor);
        expect(pastTypes()).toEqual(['setLoopRegion']);
        expect(futureTypes()).toEqual(['setTrackColor']);
        await notifications.waitForIdle();
        expect(warnings).toEqual([
            {
                message: 'Cannot undo "Set loop region from beat 4 to 12": project state has changed',
                level: 'warning',
            },
            {
                message:
                    'Skipped "Set loop region from beat 4 to 12": project state has changed; undid "Set track color"',
                level: 'warning',
            },
        ]);

        // Put the transport back to the state the retained head expects and retry.
        patchTransportState({ loopStart: 4, loopEnd: 12, isLooping: false });
        flushAutomergeStorageWrites();
        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(transportStore.value).toMatchObject({ loopStart: 0, loopEnd: 0, isLooping: false });
        expect(vocalColor()).toBe(originalColor);
        expect(pastTypes()).toEqual([]);
        expect(futureTypes()).toEqual(['setLoopRegion', 'setTrackColor']);
        await notifications.waitForIdle();
        expect(warnings).toHaveLength(2);
    });
});
