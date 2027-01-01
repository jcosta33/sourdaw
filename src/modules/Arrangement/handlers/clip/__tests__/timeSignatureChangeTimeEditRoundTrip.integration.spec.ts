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
import { automationStore } from '#/modules/Automation/stores';
import {
    getAutomationHandlers,
    isValidAutomationTimeStateRestorePlan,
    prepareAutomationTimeOperation,
    prepareAutomationTimeStateRestore,
} from '#/modules/Automation/useCases';
import { clearHandlerRegistry, undoStore } from '#/modules/Command/stores';
import { executeAppActionBatch, redo, registerProductionCommandHandlers, undo } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    getDrumPreviewBranchHandlers,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDocInLineage,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import {
    getChordTrackHandlers,
    getMidiGrooveHandlers,
    getMidiNoteTransformHandlers,
    isValidMidiTimeStateRestorePlan,
    prepareMidiGlobalTimeTransaction,
    prepareMidiTimeStateRestore,
} from '#/modules/MIDI/useCases';
import { getProjectHandlers } from '#/modules/Project/useCases';
import { timeSignatureMapStore } from '#/modules/Transport/stores';
import {
    getTransportHandlers,
    isValidTimelineMapStateRestorePlan,
    prepareTimelineMapStateRestore,
    prepareTimelineMapTimeOperation,
} from '#/modules/Transport/useCases';
import { getYeastHandlers } from '#/modules/Yeast/useCases';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Clip } from '../../../models/Track';
import { defaultTimelineEditingState, timelineEditingStore } from '../../../stores/timelineEditingStore';
import { trackStore } from '../../../stores/trackStore';
import { setArrangementEventBus } from '../../../useCases/arrangementEventBus';
import { setDeviceStateCopiers } from '../../../useCases/device/deviceStateCopiers';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { setTimeOperationDependencies } from '../../../useCases/timeOperations/timeOperationDependencies';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    setTrackGain: vi.fn(),
    setTrackMute: vi.fn(),
    setTrackSoloGate: vi.fn(),
}));

const UNDO_SESSION_KEY = 'sourdaw-undo-session';
const TRACK_ID = 'track-keys';

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

function createClipFixture(id: string, startBeat: number, endBeat: number): Clip {
    return {
        id,
        trackId: TRACK_ID,
        name: `Clip ${id}`,
        startBeat,
        endBeat,
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ffffff',
        locked: false,
        muted: false,
    };
}

function parsePersistedUndoState(raw: string | null): Record<string, unknown> {
    expect(raw).not.toBeNull();
    if (raw === null) {
        throw new Error('Expected undo session state to persist');
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('Expected persisted undo state to be an object');
    }
    return parsed as Record<string, unknown>;
}

function hydrateHandlers(): void {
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

function reloadSavedProject(): void {
    flushAutomergeStorageWrites();
    const current = getCrdtDoc('root');
    if (!current) {
        throw new Error('Expected a project to save');
    }
    const saved = Automerge.save(current);
    const loaded = Automerge.load(saved);
    expect(loaded).toEqual(current);
    expect(Automerge.getHeads(loaded)).toEqual(Automerge.getHeads(current));
    replaceCrdtDocInLineage({ id: 'root', doc: loaded });
    projectCrdtToStores({ resetProjections: true });
    hydrateHandlers();
}

describe('meter change id uniqueness across time edits and binary save/reload', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        setDeviceStateCopiers({});
        Container.clear();
        fillAudioEngineToken();
        initInputMonitoringProjectAccess();
        setNotificationEventBus(createEventBus<NotificationEvents>());
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('meter change id uniqueness round trips');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        clearHandlerRegistry();
        setArrangementEventBus({ emit: () => Promise.resolve() });
        setTimeOperationDependencies({
            savedRestorePlanValidators: {
                automation: isValidAutomationTimeStateRestorePlan,
                midi: isValidMidiTimeStateRestorePlan,
                timelineMap: isValidTimelineMapStateRestorePlan,
            },
            prepareAutomationTimeOperation,
            prepareAutomationTimeStateRestore,
            prepareMidiGlobalTimeTransaction,
            prepareMidiTimeStateRestore,
            prepareTimelineMapTimeOperation,
            prepareTimelineMapStateRestore,
        });
        timeSignatureMapStore.set({ changes: [] });
        automationStore.set({ lanes: [] });
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        timelineEditingStore.set({ ...defaultTimelineEditingState, rippleEditing: true });
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: TRACK_ID,
                    kind: 'midi',
                    clips: [{ ...createClipFixture('clip-time', 0, 32), type: 'midi' as const }],
                }),
            ],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        hydrateHandlers();
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        clearHandlerRegistry();
        timeSignatureMapStore.set({ changes: [] });
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        automationStore.set({ lanes: [] });
        timelineEditingStore.set(defaultTimelineEditingState);
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        Container.clear();
    });

    it.each([
        {
            name: 'insertTime',
            seedNumerator: 3,
            timeEdit: { type: 'insertTime', payload: { atBeat: 16, durationBeats: 8 } } as const,
            movedBeat: 40,
            expectedAfterAdd: [
                { id: 'ts-32-2', beat: 32, numerator: 5, denominator: 4 },
                { id: 'ts-32', beat: 40, numerator: 3, denominator: 4 },
            ],
        },
        {
            name: 'deleteTime',
            seedNumerator: 2,
            timeEdit: { type: 'deleteTime', payload: { startBeat: 16, endBeat: 24 } } as const,
            movedBeat: 24,
            expectedAfterAdd: [
                { id: 'ts-32', beat: 24, numerator: 2, denominator: 4 },
                { id: 'ts-32-2', beat: 32, numerator: 5, denominator: 4 },
            ],
        },
        {
            name: 'duplicateTimeRange',
            seedNumerator: 3,
            timeEdit: { type: 'duplicateTimeRange', payload: { startBeat: 16, endBeat: 24 } } as const,
            movedBeat: 40,
            expectedAfterAdd: [
                { id: 'ts-32-2', beat: 32, numerator: 5, denominator: 4 },
                { id: 'ts-32', beat: 40, numerator: 3, denominator: 4 },
            ],
        },
    ])(
        'keeps meter change ids unique across $name, addTimeSignatureChange, binary save/reload, undo and redo',
        async ({ name, seedNumerator, timeEdit, movedBeat, expectedAfterAdd }) => {
            expect(
                await executeAppActionBatch(
                    [
                        {
                            type: 'addTimeSignatureChange',
                            payload: { beat: 32, numerator: seedNumerator, denominator: 4 },
                        },
                    ],
                    { groupId: `meter-seed-${name}`, requireCompensation: true }
                )
            ).toMatchObject({ status: 'committed' });
            expect(timeSignatureMapStore.value?.changes).toEqual([
                { id: 'ts-32', beat: 32, numerator: seedNumerator, denominator: 4 },
            ]);

            expect(
                await executeAppActionBatch([structuredClone(timeEdit)], {
                    groupId: `meter-move-${name}`,
                    requireCompensation: true,
                })
            ).toMatchObject({ status: 'committed' });
            expect(timeSignatureMapStore.value?.changes).toEqual([
                { id: 'ts-32', beat: movedBeat, numerator: seedNumerator, denominator: 4 },
            ]);

            expect(
                await executeAppActionBatch(
                    [{ type: 'addTimeSignatureChange', payload: { beat: 32, numerator: 5, denominator: 4 } }],
                    { groupId: `meter-readd-${name}`, requireCompensation: true }
                )
            ).toMatchObject({ status: 'committed' });
            const bothChanges = structuredClone(timeSignatureMapStore.value?.changes ?? []);
            expect(bothChanges).toEqual(expectedAfterAdd);
            expect(new Set(bothChanges.map((change) => change.id)).size).toBe(2);
            await vi.waitFor(() =>
                expect(parsePersistedUndoState(sessionStorage.getItem(UNDO_SESSION_KEY)).past).toHaveLength(3)
            );

            reloadSavedProject();
            expect(timeSignatureMapStore.value?.changes).toEqual(bothChanges);
            expect(undoStore.value?.past).toHaveLength(3);

            expect((await undo()).headConsumed).toBe(true);
            expect(timeSignatureMapStore.value?.changes).toEqual([
                { id: 'ts-32', beat: movedBeat, numerator: seedNumerator, denominator: 4 },
            ]);

            expect((await undo()).headConsumed).toBe(true);
            expect(timeSignatureMapStore.value?.changes).toEqual([
                { id: 'ts-32', beat: 32, numerator: seedNumerator, denominator: 4 },
            ]);

            reloadSavedProject();
            await redo();
            expect(timeSignatureMapStore.value?.changes).toEqual([
                { id: 'ts-32', beat: movedBeat, numerator: seedNumerator, denominator: 4 },
            ]);

            await redo();
            expect(timeSignatureMapStore.value?.changes).toEqual(bothChanges);
        }
    );
});
