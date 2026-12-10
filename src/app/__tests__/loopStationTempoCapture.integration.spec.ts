import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    setNotificationEventBus,
    type NotifyPayload,
    type ConfirmPayload,
    type PromptPayload,
} from '#/utils/Notification/notificationEventBus';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore, takeLaneStore } from '#/modules/Arrangement/stores';
import { normalizeTrack } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, getHandlerMap, undoStore, undoHistoryStore } from '#/modules/Command/stores';
import {
    configureCommandBatchIdempotency,
    clearUndoHistory,
    undo,
    redo,
    executeAppAction,
    registerProductionCommandHandlers,
    commandProjectRevisionPort,
    commandBatchPreviewPort,
    commandBatchPreflightPort,
    migrateLegacyAppActionToVersionedCommandEnvelope,
    compileVersionedCommandBatchEnvelope,
    serializeVersionedCommandEnvelope,
    executeVersionedCommandBatchEnvelope,
    issueCommandApprovalBinding,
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

import { getProductionCommandHandlerMaps } from '../getProductionCommandHandlerMaps';

import { fillCommandRegisteredPorts } from './fillCommandRegisteredPorts';

const originalLoopStation = structuredClone(loopStationStore.value);

function collectNotifications(): NotifyPayload[] {
    const bus = createEventBus<{
        'ui.notify': NotifyPayload;
        'ui.confirm': ConfirmPayload;
        'ui.prompt': PromptPayload;
    }>();
    const notifications: NotifyPayload[] = [];
    bus.on('ui.notify', (payload) => {
        notifications.push(payload);
    });
    setNotificationEventBus(bus);
    return notifications;
}

async function replayHistory(direction: 'undo' | 'redo'): Promise<void> {
    if (direction === 'undo') {
        await undo();
        return;
    }
    await redo();
}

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

describe('project tempo admission during Loop Station capture', () => {
    beforeEach(() => {
        Container.clear();
        fillCommandRegisteredPorts();
        resetCrdtProjectAuthority('Loop Station tempo capture');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        clearUndoHistory();
        transportStore.set({ ...defaultTransportState, tempo: 120, playheadPosition: 0 });
        tempoMapStore.set({ changes: [] });
    });

    afterEach(() => {
        if (originalLoopStation) {
            loopStationStore.set(originalLoopStation);
        }
        vi.unstubAllGlobals();
        clearUndoHistory();
        clearHandlerRegistry();
        removeCrdtDoc('root');
    });

    it.each([
        { state: 'recording', tempoChangeId: undefined },
        { state: 'overdubbing', tempoChangeId: 'governing-event' },
        { state: 'queuedFinish', tempoChangeId: undefined },
        { state: 'finishing', tempoChangeId: undefined },
    ] as const)('refuses a changed BPM while a slot is $state', async ({ state, tempoChangeId }) => {
        if (tempoChangeId) {
            tempoMapStore.set({ changes: [{ id: tempoChangeId, beat: 0, tempo: 120, curve: 'instant' }] });
        }
        setSlotState('playing', state);
        const action = {
            type: 'setTempo',
            payload: tempoChangeId ? { bpm: 136, tempoChangeId } : { bpm: 136 },
        } as const;
        const readTargetTempo = () =>
            tempoChangeId ? tempoMapStore.value?.changes[0]?.tempo : transportStore.value?.tempo;

        const outcome = await executeAppAction(action).then(
            () => 'resolved',
            (error: unknown) => (error instanceof Error ? error.message : String(error))
        );

        expect({ outcome, bpm: readTargetTempo(), undo: undoStore.value?.past.length }).toEqual({
            outcome: expect.stringMatching(/Loop Station/iu),
            bpm: 120,
            undo: 0,
        });

        setSlotState('playing', 'playing');
        await executeAppAction(action);
        expect(readTargetTempo()).toBe(136);
        expect(undoStore.value?.past).toHaveLength(1);
    });
    it.each([
        { target: 'base', direction: 'undo' },
        { target: 'base', direction: 'redo' },
        { target: 'event', direction: 'undo' },
        { target: 'event', direction: 'redo' },
    ] as const)(
        'retains $target BPM history on blocked $direction and retries after capture',
        async ({ target, direction }) => {
            const notifications = collectNotifications();
            if (target === 'event') {
                tempoMapStore.set({ changes: [{ id: 'governing-event', beat: 0, tempo: 120, curve: 'instant' }] });
            }
            flushAutomergeStorageWrites();
            setSlotState('playing');
            await executeAppAction({
                type: 'setTempo',
                payload: target === 'event' ? { bpm: 136, tempoChangeId: 'governing-event' } : { bpm: 136 },
            });
            expect(undoHistoryStore.value?.past.at(-1)).toMatchObject({
                inverseAction: { type: 'restoreTempoEdit' },
                redoAction: { type: 'restoreTempoEdit' },
            });
            if (direction === 'redo') {
                await undo();
            }
            const readTempo = () =>
                target === 'event' ? tempoMapStore.value?.changes[0]?.tempo : transportStore.value?.tempo;
            const beforeTempo = readTempo();
            const beforeDocument = structuredClone(getCrdtDoc('root'));
            const beforeHistory = structuredClone(undoHistoryStore.value);
            const entryId = (direction === 'undo' ? beforeHistory?.past : beforeHistory?.future)?.at(-1)?.id;
            expect(entryId).toBeDefined();
            setSlotState('playing', 'overdubbing');
            await replayHistory(direction);
            expect(readTempo()).toBe(beforeTempo);
            expect(getCrdtDoc('root')).toEqual(beforeDocument);
            expect(undoHistoryStore.value).toEqual(beforeHistory);
            expect(notifications).toEqual([
                { message: 'Stop Loop Station capture before changing tempo.', level: 'warning' },
            ]);
            setSlotState('playing', 'playing');
            await replayHistory(direction);
            expect(readTempo()).toBe(direction === 'undo' ? 120 : 136);
            expect(
                (direction === 'undo' ? undoHistoryStore.value?.future : undoHistoryStore.value?.past)?.at(-1)?.id
            ).toBe(entryId);
        }
    );
    it.each(['undo', 'redo'] as const)('warns and retains legacy scalar BPM history on %s', async (direction) => {
        const notifications = collectNotifications();
        setSlotState('playing');
        await executeAppAction({ type: 'setTempo', payload: { bpm: 136 } });
        const state = undoHistoryStore.value;
        const entry = state?.past.at(-1);
        if (!state || entry?.kind !== 'action') {
            throw new Error('Expected tempo history');
        }
        undoHistoryStore.set({
            ...state,
            past: [
                {
                    ...entry,
                    inverseAction: { type: 'setTempo', payload: { bpm: 120, tempoChangeId: null, expectedBpm: 136 } },
                    redoAction: { type: 'setTempo', payload: { bpm: 136, tempoChangeId: null, expectedBpm: 120 } },
                },
            ],
        });
        if (direction === 'redo') {
            await undo();
        }
        const before = structuredClone(undoHistoryStore.value);
        const document = structuredClone(getCrdtDoc('root'));
        const bpm = transportStore.value?.tempo;
        setSlotState('overdubbing');
        await replayHistory(direction);
        expect(transportStore.value?.tempo).toBe(bpm);
        expect(getCrdtDoc('root')).toEqual(document);
        expect(undoHistoryStore.value).toEqual(before);
        expect(notifications).toEqual([
            { message: 'Stop Loop Station capture before changing tempo.', level: 'warning' },
        ]);
        setSlotState('playing');
        await replayHistory(direction);
        expect(transportStore.value?.tempo).toBe(direction === 'undo' ? 120 : 136);
    });
    it('keeps isolated replay refusal silent', async () => {
        const notifications = collectNotifications();
        setSlotState('playing');
        await executeAppAction({ type: 'setTempo', payload: { bpm: 136 } });
        const entry = undoHistoryStore.value?.past.at(-1);
        if (entry?.kind !== 'action' || entry.inverseAction?.type !== 'restoreTempoEdit') {
            throw new Error('Expected tempo inverse');
        }
        const inverse = entry.inverseAction;
        const handler = getHandlerMap().restoreTempoEdit;
        if (!handler) {
            throw new Error('Expected restore tempo handler');
        }
        setSlotState('overdubbing');
        flushAutomergeStorageWrites();
        const workspace = createCommandPreviewWorkspace(captureProjectRevision());
        try {
            workspace.scope(() => {
                expect(
                    handler.execute(inverse, {
                        actions: [inverse],
                        actionIndex: 0,
                        replaysRecordedHistory: true,
                        executionMode: 'isolated-preview',
                    })
                ).toMatchObject({ status: 'conflict', blocked: true });
            });
            expect(notifications).toEqual([]);
        } finally {
            workspace.release();
        }
    });
    it('allows unrelated project history during capture', async () => {
        setSlotState('playing');
        const initial = transportStore.value?.metronomeEnabled;
        await executeAppAction({ type: 'setMetronomeEnabled', payload: { enabled: !initial } });
        setSlotState('overdubbing');
        await undo();
        expect(transportStore.value?.metronomeEnabled).toBe(initial);
        await redo();
        expect(transportStore.value?.metronomeEnabled).toBe(!initial);
    });
    it('allows a genuine no-op during capture and an edit before capture starts', async () => {
        setSlotState('recording');
        await expect(executeAppAction({ type: 'setTempo', payload: { bpm: 120 } })).resolves.toBeUndefined();
        expect(undoStore.value?.past).toHaveLength(0);
        setSlotState('waiting');
        await executeAppAction({ type: 'setTempo', payload: { bpm: 125 } });
        expect(transportStore.value?.tempo).toBe(125);
        expect(undoStore.value?.past).toHaveLength(1);
    });
    it('refuses the previewed command when capture starts before live application', async () => {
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
        vi.stubGlobal('navigator', {
            ...navigator,
            locks: { request: (_name: string, _options: LockOptions, task: () => unknown) => Promise.resolve(task()) },
        });
        configureCommandBatchIdempotency({ canExecute: () => true });
        commandProjectRevisionPort.setProvider(captureProjectRevision);
        commandBatchPreviewPort.setProvider(createCommandPreviewWorkspace);
        commandBatchPreflightPort.setProvider(() => ({
            audioGraphValid: true,
            availableAssetHashes: [],
            availableAudioBufferIds: ['buffer'],
            lockedRanges: [],
            projectId: 'tempo-preview',
            projectInvariantsValid: true,
            targetFingerprints: {},
        }));
        flushAutomergeStorageWrites();
        const revision = captureProjectRevision();
        const command = migrateLegacyAppActionToVersionedCommandEnvelope({
            action: { type: 'setTempo', payload: { bpm: 136 } },
            expectedEffect: 'Tempo becomes 136 BPM.',
            normalizedProjectRevision: revision,
        });
        const compile = (mode: 'preview' | 'commit') =>
            compileVersionedCommandBatchEnvelope({
                baseRevision: revision,
                batchId: `tempo-${mode}`,
                commands: [serializeVersionedCommandEnvelope(command)],
                intent: 'Change tempo',
                mode,
                projectId: 'tempo-preview',
                runId: `tempo-${mode}`,
            });
        const previewBatch = compile('preview');
        const preview = await executeVersionedCommandBatchEnvelope({
            authority: previewBatch.authority,
            serialized: previewBatch.serialized,
        });
        expect(preview, JSON.stringify(preview)).toMatchObject({
            status: 'previewed',
            projectDocument: { transport: { tempo: 136 } },
        });
        if (preview.status !== 'previewed') {
            throw new Error('Expected tempo preview');
        }
        preview.resource.release();
        const document = getCrdtDoc('root');
        const sources = structuredClone(trackStore.value);
        setSlotState('recording');
        const commit = compile('commit');
        const result = await executeVersionedCommandBatchEnvelope({
            authority: commit.authority,
            serialized: commit.serialized,
            approvalBinding: issueCommandApprovalBinding({
                authority: commit.authority,
                serialized: commit.serialized,
                validate: () => ({ status: 'valid' }),
            }),
        });
        expect(result).toMatchObject({
            status: 'conflicted',
            blocked: true,
            reason: expect.stringMatching(/Loop Station/u),
        });
        expect(transportStore.value?.tempo).toBe(120);
        expect(getCrdtDoc('root')).toBe(document);
        expect(trackStore.value).toEqual(sources);
        expect(trackStore.value?.tracks[0]?.clips[0]).not.toHaveProperty('audioOffsetSeconds');
        expect(undoStore.value?.past).toHaveLength(0);
        setSlotState('playing');
        await executeAppAction({ type: 'setTempo', payload: { bpm: 136 } });
        expect(transportStore.value?.tempo).toBe(136);
        expect(trackStore.value?.tracks[0]?.clips[0]).toMatchObject({ audioOffsetSeconds: 3 });
        expect(undoStore.value?.past).toHaveLength(1);
    });
});
