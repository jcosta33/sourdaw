import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { automationStore } from '#/modules/Automation/stores';
import { clearHandlerRegistry, macroStore, undoHistoryStore, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    getExecutableCommandRegistrations,
    getInternalUndoSessionReplayContracts,
    redo,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { type AppAction } from '#/utils/handlerContract';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { gainEnvelopeStore } from '../../stores/gainEnvelopeStore';
import { markerStore } from '../../stores/markerStore';
import { defaultTrackState, trackStore } from '../../stores/trackStore';
import { setArrangementEventBus } from '../arrangementEventBus';
import { createTrack } from '../createTrack';
import { getArrangementHandlers } from '../getArrangementHandlers';
import { setTrackStoreState } from '../setTrackStoreState';
import { setVcaRuntimeProjectionDependencies } from '../vca/vcaRuntimeProjectionDependencies';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

// Audit #4591 — timeline and mixer surfaces edit project truth by calling these
// use cases directly (the ruler's marker flags, ArrangementBar, InlineTrackName,
// TrackListView, ClipGainEnvelopeSection, the channel strip VCA menu). None of
// them records history, so Undo skips the edit and reverts the one before it.
// Real production handlers, stores, dispatch and undo machinery.
//
// #4617 routed the surfaces through `executeAppAction`; every case below
// dispatches the exact action its surface now dispatches. (The marker-rename,
// gain-envelope and Modulation-Matrix cases originally called the bare use
// cases their surfaces still called; those actions exist now, so they were
// adapted to the dispatched actions like the rest.)

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

type ArrangementTrackEvents = {
    'track.removed': { trackId: string };
    'track.selectionChanged': { trackId: string | null; previousTrackId: string | null };
};

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

describe('direct timeline and mixer edits and Undo', () => {
    let notifications: NotifyPayload[] = [];
    let unsubscribeFromNotifications: () => void = () => undefined;

    beforeEach(() => {
        setVcaRuntimeProjectionDependencies({ reconcileVcaRuntimeGain: vi.fn() });
        Container.clear();
        fillAudioEngineToken();
        const notificationEventBus = createEventBus<NotificationEvents>();
        notifications = [];
        unsubscribeFromNotifications = notificationEventBus.on('ui.notify', (notification) => {
            notifications.push(notification);
        });
        setNotificationEventBus(notificationEventBus);
        setArrangementEventBus(createEventBus<ArrangementTrackEvents>());
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('direct edit undo integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        automationStore.set({ lanes: [] });
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        markerStore.set({ markers: [], sections: [] });
        setTrackStoreState({
            ...defaultTrackState,
            tracks: [
                createTrack({ id: 't-drums', name: 'Drums', kind: 'midi' }),
                createTrack({ id: 't-bass', name: 'Bass', kind: 'midi' }),
            ],
            selectedTrackId: 't-drums',
        });
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        setTrackStoreState(structuredClone(defaultTrackState));
        markerStore.set({ markers: [], sections: [] });
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        unsubscribeFromNotifications();
        unsubscribeFromNotifications = () => undefined;
        Container.clear();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    const trackColor = (): string | undefined =>
        trackStore.value?.tracks.find((track) => track.id === 't-drums')?.color;

    async function colourTrackThenEdit(edit: () => void | Promise<void>): Promise<void> {
        await executeAppAction({ type: 'setTrackColor', payload: { trackId: 't-drums', color: '#222222' } });
        await edit();
        await undo();
    }

    function seedClipVox(): void {
        setTrackStoreState({
            ...defaultTrackState,
            tracks: [
                {
                    ...createTrack({ id: 't-drums', name: 'Drums', kind: 'midi' }),
                    clips: [
                        {
                            id: 'clip-vox',
                            trackId: 't-drums',
                            name: 'Vocal',
                            type: 'audio',
                            startBeat: 0,
                            endBeat: 8,
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                            gain: 1,
                            muted: false,
                            locked: false,
                            color: '#4488ff',
                        },
                    ],
                },
                createTrack({ id: 't-bass', name: 'Bass', kind: 'midi' }),
            ],
            selectedTrackId: 't-drums',
        });
    }

    function currentOperationVersion(actionType: string): number {
        const executable = getExecutableCommandRegistrations().find(
            (registration) => registration.actionType === actionType
        );
        if (executable) {
            return executable.operationVersion;
        }
        const internal = getInternalUndoSessionReplayContracts().find((contract) => contract.actionType === actionType);
        if (!internal) {
            throw new Error(`Expected a registered replay contract for ${actionType}`);
        }
        return internal.operationVersion;
    }

    function replayEntryWithVersions(entry: {
        id: string;
        label: string;
        action: AppAction;
        inverseAction: AppAction | null;
        redoAction: AppAction | undefined;
    }) {
        const versions: {
            inverseActionOperationVersion?: number;
            redoActionOperationVersion?: number;
        } = {};
        if (entry.inverseAction !== null) {
            versions.inverseActionOperationVersion = currentOperationVersion(entry.inverseAction.type);
        }
        if (entry.redoAction !== undefined) {
            versions.redoActionOperationVersion = currentOperationVersion(entry.redoAction.type);
        }
        return {
            ...entry,
            kind: 'action',
            timestamp: 1,
            source: 'manual',
            actionOperationVersion: currentOperationVersion(entry.action.type),
            ...versions,
        };
    }

    function gainEnvelopeReplayEntries() {
        seedClipVox();
        const priorEnvelope = {
            clipId: 'clip-vox',
            enabled: true,
            points: [
                { id: 'p1', beatOffset: 0, gainDb: 0 },
                { id: 'p2', beatOffset: 4, gainDb: -9 },
            ],
        };
        gainEnvelopeStore.set({ envelopes: { 'clip-vox': structuredClone(priorEnvelope) } });
        const handlers = getArrangementHandlers();

        const setAction: Extract<AppAction, { type: 'setClipGainEnvelope' }> = {
            type: 'setClipGainEnvelope',
            payload: {
                clipId: 'clip-vox',
                envelope: { ...priorEnvelope, enabled: false },
                expectedEnvelope: priorEnvelope,
            },
        };
        const addAction: Extract<AppAction, { type: 'addGainEnvelopePoint' }> = {
            type: 'addGainEnvelopePoint',
            payload: { clipId: 'clip-vox', beatOffset: 2, gainDb: -3, pointId: 'gep-replay' },
        };
        const removeAction: Extract<AppAction, { type: 'removeGainEnvelopePoint' }> = {
            type: 'removeGainEnvelopePoint',
            payload: {
                clipId: 'clip-vox',
                pointId: 'p2',
                expectedPoint: structuredClone(priorEnvelope.points[1]!),
            },
        };
        const resetAction: Extract<AppAction, { type: 'resetClipGainEnvelope' }> = {
            type: 'resetClipGainEnvelope',
            payload: { clipId: 'clip-vox' },
        };
        const toggleAction: Extract<AppAction, { type: 'toggleClipGainEnvelope' }> = {
            type: 'toggleClipGainEnvelope',
            payload: { clipId: 'clip-vox', expectedEnabled: true },
        };

        const setDesc = handlers.setClipGainEnvelope.describe(setAction);
        const addDesc = handlers.addGainEnvelopePoint.describe(addAction);
        const removeDesc = handlers.removeGainEnvelopePoint.describe(removeAction);
        const resetDesc = handlers.resetClipGainEnvelope.describe(resetAction);
        const toggleDesc = handlers.toggleClipGainEnvelope.describe(toggleAction);

        return [
            {
                label: setDesc.label,
                action: setAction,
                inverseAction: setDesc.inverseAction ?? null,
                redoAction: setDesc.redoAction,
            },
            {
                label: addDesc.label,
                action: addAction,
                inverseAction: addDesc.inverseAction ?? null,
                redoAction: addDesc.redoAction,
            },
            {
                label: removeDesc.label,
                action: removeAction,
                inverseAction: removeDesc.inverseAction ?? null,
                redoAction: removeDesc.redoAction,
            },
            {
                label: resetDesc.label,
                action: resetAction,
                inverseAction: resetDesc.inverseAction ?? null,
                redoAction: resetDesc.redoAction,
            },
            {
                label: toggleDesc.label,
                action: toggleAction,
                inverseAction: toggleDesc.inverseAction ?? null,
                redoAction: toggleDesc.redoAction,
            },
        ];
    }

    it('undoes a marker deleted from its flag', async () => {
        markerStore.set({ markers: [{ id: 'm1', beat: 8, name: 'Chorus', color: '#f00' }], sections: [] });
        await colourTrackThenEdit(() => executeAppAction({ type: 'removeMarker', payload: { markerId: 'm1' } }));
        expect.soft(markerStore.value?.markers.map((marker) => marker.id)).toEqual(['m1']);
        expect.soft(trackColor()).toBe('#222222');
    });

    it('undoes a marker renamed at its flag', async () => {
        markerStore.set({ markers: [{ id: 'm1', beat: 8, name: 'Chorus', color: '#f00' }], sections: [] });
        await colourTrackThenEdit(() =>
            executeAppAction({ type: 'renameMarker', payload: { markerId: 'm1', name: 'Bridge' } })
        );
        expect.soft(markerStore.value?.markers[0]?.name).toBe('Chorus');
        expect.soft(trackColor()).toBe('#222222');
    });

    it('undoes a section deleted from the arrangement bar', async () => {
        markerStore.set({
            markers: [],
            sections: [{ id: 's1', startBeat: 0, endBeat: 16, name: 'Verse', color: '#111' }],
        });
        await colourTrackThenEdit(() => executeAppAction({ type: 'removeSection', payload: { sectionId: 's1' } }));
        expect.soft(markerStore.value?.sections.map((section) => section.id)).toEqual(['s1']);
        expect.soft(trackColor()).toBe('#222222');
    });

    it('undoes a gapped section reorder instead of the edit beneath it (#4962)', async () => {
        markerStore.set({
            markers: [{ id: 'm1', beat: 20, name: 'Chorus', color: '#f00' }],
            sections: [
                { id: 's1', startBeat: 0, endBeat: 16, name: 'Intro', color: '#111' },
                { id: 's2', startBeat: 24, endBeat: 40, name: 'Verse', color: '#222' },
            ],
        });
        await colourTrackThenEdit(async () => {
            await executeAppAction({ type: 'renameMarker', payload: { markerId: 'm1', name: 'Bridge' } });
            await executeAppAction({ type: 'reorderSection', payload: { sectionId: 's1', direction: 'right' } });
        });
        // One undo reverts the reorder exactly — both spans and the gap — while
        // the marker rename beneath it stays put.
        expect.soft(markerStore.value?.sections).toEqual([
            { id: 's1', startBeat: 0, endBeat: 16, name: 'Intro', color: '#111' },
            { id: 's2', startBeat: 24, endBeat: 40, name: 'Verse', color: '#222' },
        ]);
        expect.soft(markerStore.value?.markers[0]?.name).toBe('Bridge');
        expect.soft(trackColor()).toBe('#222222');
    });

    it('undoes a fractional-beat section reorder to the exact beats', async () => {
        markerStore.set({
            markers: [],
            sections: [
                { id: 's1', startBeat: 0.1, endBeat: 16.3, name: 'Intro', color: '#111' },
                { id: 's2', startBeat: 16.3, endBeat: 32.5, name: 'Verse', color: '#222' },
            ],
        });
        await colourTrackThenEdit(() =>
            executeAppAction({ type: 'reorderSection', payload: { sectionId: 's1', direction: 'right' } })
        );
        expect.soft(markerStore.value?.sections).toEqual([
            { id: 's1', startBeat: 0.1, endBeat: 16.3, name: 'Intro', color: '#111' },
            { id: 's2', startBeat: 16.3, endBeat: 32.5, name: 'Verse', color: '#222' },
        ]);
        expect.soft(trackColor()).toBe('#222222');
    });

    it('undoes a track renamed in its header', async () => {
        await colourTrackThenEdit(() =>
            executeAppAction({ type: 'renameTrack', payload: { trackId: 't-bass', name: 'Sub' } })
        );
        expect.soft(trackStore.value?.tracks.find((track) => track.id === 't-bass')?.name).toBe('Bass');
        expect.soft(trackColor()).toBe('#222222');
    });

    it('undoes a track dragged to a new position', async () => {
        await colourTrackThenEdit(() =>
            executeAppAction({ type: 'reorderTrack', payload: { trackId: 't-bass', newIndex: 0 } })
        );
        expect.soft(trackStore.value?.tracks.map((track) => track.id)).toEqual(['t-drums', 't-bass']);
        expect.soft(trackColor()).toBe('#222222');
    });

    it('undoes a clip gain envelope reset from the inspector', async () => {
        seedClipVox();
        gainEnvelopeStore.set({
            envelopes: {
                'clip-vox': {
                    clipId: 'clip-vox',
                    enabled: true,
                    points: [
                        { id: 'p1', beatOffset: 0, gainDb: 0 },
                        { id: 'p2', beatOffset: 4, gainDb: -9 },
                    ],
                },
            },
        });
        await colourTrackThenEdit(() =>
            executeAppAction({ type: 'resetClipGainEnvelope', payload: { clipId: 'clip-vox' } })
        );
        expect.soft(gainEnvelopeStore.value?.envelopes['clip-vox']?.points).toHaveLength(2);
        expect.soft(trackColor()).toBe('#222222');
    });

    it('undoes a VCA assignment toggled from the channel strip menu', async () => {
        const currentTracks = trackStore.value?.tracks ?? [];
        const baseTrack = currentTracks[0]!;
        trackStore.set({
            ...trackStore.value!,
            tracks: [
                ...currentTracks,
                { ...baseTrack, id: 'vca-1', name: 'Rhythm', kind: 'vca', clips: [], devices: [] },
            ],
        });
        await colourTrackThenEdit(() =>
            executeAppAction({ type: 'setTrackVca', payload: { trackId: 't-bass', vcaTrackId: 'vca-1' } })
        );
        const bass = trackStore.value?.tracks.find((track) => track.id === 't-bass');
        expect.soft(bass?.vcaGroupId ?? null).toBeNull();
        expect.soft(trackColor()).toBe('#222222');
    });

    it('refuses redo of addGainEnvelopePoint on a non-empty envelope after collaborator clip deletion or envelope edit', async () => {
        const seedTrackWithClip = () =>
            setTrackStoreState({
                ...defaultTrackState,
                tracks: [
                    {
                        ...createTrack({ id: 't-vox', name: 'Vox', kind: 'audio' }),
                        clips: [
                            {
                                id: 'clip-vox',
                                trackId: 't-vox',
                                name: 'Vocal',
                                type: 'audio',
                                startBeat: 0,
                                endBeat: 8,
                                fadeInBeats: 0,
                                fadeOutBeats: 0,
                                gain: 1,
                                muted: false,
                                locked: false,
                                color: '#4488ff',
                            },
                        ],
                    },
                ],
                selectedTrackId: 't-vox',
            });
        const initialEnvelope = {
            clipId: 'clip-vox',
            enabled: true,
            points: [
                { id: 'p1', beatOffset: 0, gainDb: 0 },
                { id: 'p2', beatOffset: 4, gainDb: -9 },
            ],
        };

        // 1. Collaborator edits the envelope after undo -> redo conflicts without mutating
        seedTrackWithClip();
        gainEnvelopeStore.set({ envelopes: { 'clip-vox': structuredClone(initialEnvelope) } });
        await executeAppAction({
            type: 'addGainEnvelopePoint',
            payload: { clipId: 'clip-vox', beatOffset: 2, gainDb: -3 },
        });
        expect(await undo()).toEqual({ headConsumed: true });
        const collaboratorEnvelope = {
            clipId: 'clip-vox',
            enabled: false,
            points: [{ id: 'p1', beatOffset: 0, gainDb: 2 }],
        };
        gainEnvelopeStore.set({ envelopes: { 'clip-vox': structuredClone(collaboratorEnvelope) } });

        await redo();
        expect(undoStore.value?.past).toHaveLength(0);
        expect(undoStore.value?.future).toHaveLength(1);
        expect(notifications.at(-1)?.message).toContain('Cannot redo');
        expect(gainEnvelopeStore.value?.envelopes['clip-vox']).toEqual(collaboratorEnvelope);

        // 2. Collaborator deletes the clip after undo -> redo conflicts without writing an orphaned envelope
        clearUndoHistory();
        seedTrackWithClip();
        gainEnvelopeStore.set({ envelopes: { 'clip-vox': structuredClone(initialEnvelope) } });
        await executeAppAction({
            type: 'addGainEnvelopePoint',
            payload: { clipId: 'clip-vox', beatOffset: 2, gainDb: -3 },
        });
        expect(await undo()).toEqual({ headConsumed: true });
        setTrackStoreState({
            ...defaultTrackState,
            tracks: [createTrack({ id: 't-vox', name: 'Vox', kind: 'audio' })],
            selectedTrackId: 't-vox',
        });
        gainEnvelopeStore.set({ envelopes: {} });

        await redo();
        expect(undoStore.value?.past).toHaveLength(0);
        expect(undoStore.value?.future).toHaveLength(1);
        expect(notifications.at(-1)?.message).toContain('Cannot redo');
        expect(gainEnvelopeStore.value?.envelopes['clip-vox']).toBeUndefined();
    });

    const gainEnvelopeActionTypes = [
        'setClipGainEnvelope',
        'addGainEnvelopePoint',
        'removeGainEnvelopePoint',
        'resetClipGainEnvelope',
        'toggleClipGainEnvelope',
    ] as const;

    function hydrateSessionEntries(past: unknown[], future: unknown[]): void {
        sessionStorage.setItem('sourdaw-undo-session', JSON.stringify({ past, future }));
        clearHandlerRegistry();
        clearUndoHistory();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
    }

    function tamperedGainEnvelopeEntry(actionType: (typeof gainEnvelopeActionTypes)[number]) {
        const entry = gainEnvelopeReplayEntries().find((candidate) => candidate.action.type === actionType);
        if (!entry) {
            throw new Error(`Expected a gain-envelope replay entry for ${actionType}`);
        }
        const tampered = structuredClone(entry);
        if (tampered.inverseAction === null) {
            throw new Error(`Expected an inverse action for ${actionType}`);
        }
        switch (actionType) {
            case 'setClipGainEnvelope':
            case 'removeGainEnvelopePoint':
            case 'resetClipGainEnvelope':
                if (tampered.inverseAction.type !== 'setClipGainEnvelope') {
                    throw new Error(`Expected a setClipGainEnvelope inverse for ${actionType}`);
                }
                delete tampered.inverseAction.payload.expectedEnvelope;
                break;
            case 'addGainEnvelopePoint':
                if (tampered.inverseAction.type !== 'removeGainEnvelopePoint') {
                    throw new Error(`Expected a removeGainEnvelopePoint inverse for ${actionType}`);
                }
                delete tampered.inverseAction.payload.expectedPoint;
                break;
            case 'toggleClipGainEnvelope':
                if (tampered.inverseAction.type !== 'toggleClipGainEnvelope') {
                    throw new Error(`Expected a toggleClipGainEnvelope inverse for ${actionType}`);
                }
                delete tampered.inverseAction.payload.expectedEnabled;
                break;
        }
        return tampered;
    }

    it('hydrates all five guarded gain-envelope entries through their registered forward replay contracts', () => {
        const entries = gainEnvelopeReplayEntries();
        const contracts = getInternalUndoSessionReplayContracts();
        for (const actionType of gainEnvelopeActionTypes) {
            const contract = contracts.find((candidate) => candidate.actionType === actionType);
            expect(contract).toMatchObject({ actionType, operationVersion: 1, role: 'forward' });
            expect(contract?.validateEntry).toBeTypeOf('function');
        }
        for (const entry of entries) {
            expect(
                contracts.find((candidate) => candidate.actionType === entry.action.type)?.validateEntry?.(entry)
            ).toBe(true);
        }

        const persisted = entries.map((entry, index) =>
            replayEntryWithVersions({ ...entry, id: `guarded-gain-${index + 1}` })
        );
        hydrateSessionEntries(persisted, []);

        expect(undoHistoryStore.value?.past.map((entry) => entry.id)).toEqual(persisted.map((entry) => entry.id));
        expect(
            undoHistoryStore.value?.past.map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind))
        ).toEqual([...gainEnvelopeActionTypes]);
        expect(undoHistoryStore.value?.future).toEqual([]);
        sessionStorage.removeItem('sourdaw-undo-session');
    });

    it.each(gainEnvelopeActionTypes)(
        'rejects a tampered %s entry through its registered validator, not for lack of a contract',
        (actionType) => {
            const contract = getInternalUndoSessionReplayContracts().find(
                (candidate) => candidate.actionType === actionType
            );
            expect(contract).toMatchObject({ actionType, operationVersion: 1, role: 'forward' });
            expect(contract?.validateEntry).toBeTypeOf('function');
            const tampered = tamperedGainEnvelopeEntry(actionType);
            expect(contract?.validateArguments(tampered.action.payload)).toBe(true);
            expect(contract?.validateEntry?.(tampered)).toBe(false);

            const persisted = replayEntryWithVersions({
                ...tampered,
                id: `tampered-${actionType}`,
            });
            hydrateSessionEntries([persisted], []);

            expect(undoHistoryStore.value?.past).toEqual([]);
            expect(undoHistoryStore.value?.future).toEqual([]);
            sessionStorage.removeItem('sourdaw-undo-session');
        }
    );

    it('drops each legacy entry when it is nearest the present, proving each claimed validator is consulted', () => {
        const legacyBypass = {
            id: 'legacy-bypass',
            kind: 'action',
            label: 'Bypass device',
            timestamp: 1,
            source: 'manual',
            action: { type: 'bypassDevice', payload: { deviceId: 'd1', bypassed: true } },
            inverseAction: { type: 'bypassDevice', payload: { deviceId: 'd1', bypassed: false } },
            actionOperationVersion: currentOperationVersion('bypassDevice'),
            inverseActionOperationVersion: currentOperationVersion('bypassDevice'),
        };
        const guardedBypass = {
            id: 'guarded-bypass',
            kind: 'action',
            label: 'Bypass device',
            timestamp: 4,
            source: 'manual',
            action: { type: 'bypassDevice', payload: { deviceId: 'd1', bypassed: true } },
            inverseAction: {
                type: 'bypassDevice',
                payload: { deviceId: 'd1', bypassed: false, expectedBypassed: true },
            },
            redoAction: { type: 'bypassDevice', payload: { deviceId: 'd1', bypassed: true, expectedBypassed: false } },
            actionOperationVersion: currentOperationVersion('bypassDevice'),
            inverseActionOperationVersion: currentOperationVersion('bypassDevice'),
            redoActionOperationVersion: currentOperationVersion('bypassDevice'),
        };
        const legacyAdd = {
            id: 'legacy-add',
            kind: 'action',
            label: 'Add EQ',
            timestamp: 2,
            source: 'manual',
            action: { type: 'addDevice', payload: { trackId: 't-drums', deviceType: 'builtin-eq', deviceId: 'd2' } },
            inverseAction: { type: 'removeDevice', payload: { deviceId: 'd2' } },
            actionOperationVersion: currentOperationVersion('addDevice'),
            inverseActionOperationVersion: currentOperationVersion('removeDevice'),
        };
        const legacyToggleEnvelope = {
            id: 'legacy-toggle-env',
            kind: 'action',
            label: 'Toggle gain envelope',
            timestamp: 3,
            source: 'manual',
            action: { type: 'toggleClipGainEnvelope', payload: { clipId: 'clip-vox' } },
            inverseAction: { type: 'toggleClipGainEnvelope', payload: { clipId: 'clip-vox' } },
            actionOperationVersion: currentOperationVersion('toggleClipGainEnvelope'),
            inverseActionOperationVersion: currentOperationVersion('toggleClipGainEnvelope'),
        };

        for (const [stack, entry] of [
            ['past', legacyBypass],
            ['future', legacyBypass],
            ['past', legacyAdd],
            ['future', legacyAdd],
            ['past', legacyToggleEnvelope],
            ['future', legacyToggleEnvelope],
        ] as const) {
            hydrateSessionEntries(stack === 'past' ? [entry] : [], stack === 'future' ? [entry] : []);
            expect({
                stack,
                id: entry.id,
                past: undoHistoryStore.value?.past,
                future: undoHistoryStore.value?.future,
            }).toEqual({ stack, id: entry.id, past: [], future: [] });
        }

        hydrateSessionEntries([legacyBypass, guardedBypass], []);
        expect(undoHistoryStore.value?.past.map((entry) => entry.id)).toEqual(['guarded-bypass']);
        expect(undoHistoryStore.value?.future).toEqual([]);
        sessionStorage.removeItem('sourdaw-undo-session');
    });
});
