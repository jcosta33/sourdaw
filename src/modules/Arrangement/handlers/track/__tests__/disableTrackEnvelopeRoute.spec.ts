import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

await vi.hoisted(async () => {
    const { createMockAudioContext, createMockAudioNode } = await import('#/helpers/__tests__/audioContext.mock');
    // The engine mutes a disabled track's strip, which needs a context to build the strip on.
    vi.stubGlobal('AudioContext', createMockAudioContext);
    vi.stubGlobal('AudioWorkletNode', function MockAudioWorkletNode(this: object) {
        Object.assign(this, createMockAudioNode('audio-worklet'));
    });
});

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { createMockAudioContext, createMockAudioNode } from '#/helpers/__tests__/audioContext.mock';
import { Container } from '#/infra/di/Container';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    commandBatchPreflightPort,
    commandProjectRevisionPort,
    configureCommandBatchIdempotency,
    compileVersionedCommandBatchEnvelope,
    executeAppActionBatch,
    executeVersionedCommandBatchEnvelope,
    issueCommandApprovalBinding,
    migrateLegacyAppActionToVersionedCommandEnvelope,
    resetActionReplayAuthority,
    serializeVersionedCommandEnvelope,
} from '#/modules/Command/useCases';
import {
    captureProjectRevision,
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { type AppAction } from '#/utils/handlerContract';
import { MAX_TRACK_NOTES_LENGTH } from '#/utils/trackNotesLimits';

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { trackStore } from '../../../stores/trackStore';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';

function readTrack(trackId: string) {
    return trackStore.value?.tracks.find((track) => track.id === trackId);
}

async function runActionThroughEnvelope(action: AppAction, intent: string, key: string) {
    const baseRevision = captureProjectRevision();
    commandProjectRevisionPort.setProvider(() => baseRevision);
    commandBatchPreflightPort.setProvider(({ targetIds }) => ({
        audioGraphValid: true,
        availableAssetHashes: [],
        availableAudioBufferIds: [],
        lockedRanges: [],
        projectId: `project-${key}`,
        projectInvariantsValid: true,
        targetFingerprints: Object.fromEntries(targetIds.map((targetId) => [targetId, `present:${targetId}`])),
    }));
    const command = migrateLegacyAppActionToVersionedCommandEnvelope({
        action,
        normalizedProjectRevision: baseRevision,
    });
    const batch = compileVersionedCommandBatchEnvelope({
        baseRevision,
        batchId: `batch-${key}`,
        commands: [serializeVersionedCommandEnvelope(command)],
        intent,
        mode: 'commit',
        projectId: `project-${key}`,
        runId: `run-${key}`,
    });
    return executeVersionedCommandBatchEnvelope({
        approvalBinding: issueCommandApprovalBinding({
            authority: batch.authority,
            serialized: batch.serialized,
            validate: () => ({ status: 'valid' }),
        }),
        authority: batch.authority,
        serialized: batch.serialized,
    });
}

function runDisableThroughEnvelope(trackId: string, disabled: boolean, key: string) {
    return runActionThroughEnvelope({ type: 'disableTrack', payload: { trackId, disabled } }, 'Disable a track', key);
}

describe('disableTrack through the versioned envelope route', () => {
    beforeEach(() => {
        Container.clear();
        fillAudioEngineToken();
        // The engine mutes a disabled track's strip, which needs a context to build the strip on.
        vi.stubGlobal('AudioContext', createMockAudioContext);
        vi.stubGlobal('AudioWorkletNode', function MockAudioWorkletNode(this: object) {
            Object.assign(this, createMockAudioNode('audio-worklet'));
        });
        vi.stubGlobal('navigator', {
            ...navigator,
            locks: {
                request: (_name: string, _options: LockOptions, task: () => unknown) => Promise.resolve(task()),
            },
        });
        configureCommandBatchIdempotency({ canExecute: () => true });
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('disable track envelope route');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        trackStore.set({
            tracks: [
                TrackDummy.create({ id: 'master', name: 'Master', kind: 'master' }),
                TrackDummy.create({ id: 'track-1' }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        localStorage.removeItem('sourdaw:command-batch-idempotency:v1');
        vi.unstubAllGlobals();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
        configureAutomergeStoragePort(null);
        Container.clear();
    });

    it('disables an ordinary track', async () => {
        const result = await runDisableThroughEnvelope('track-1', true, 'ordinary');

        expect(result).toMatchObject({ status: 'committed' });
        expect(readTrack('track-1')?.disabled).toBe(true);
    });

    it('refuses to disable the master track and leaves it unchanged', async () => {
        const result = await runDisableThroughEnvelope('master', true, 'master');

        expect(result).toMatchObject({ status: 'conflicted' });
        expect(JSON.stringify(result)).toContain('The master track cannot be disabled');
        expect(readTrack('master')?.disabled).toBe(false);
    });

    it('refuses a new hideTrack on a VCA track through the envelope route and leaves it shown', async () => {
        trackStore.set({
            tracks: [
                TrackDummy.create({ id: 'master', name: 'Master', kind: 'master' }),
                TrackDummy.create({ id: 'track-1' }),
                TrackDummy.create({ id: 'vca-1', name: 'VCA 1', kind: 'vca' }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();

        const action: AppAction = { type: 'hideTrack', payload: { trackId: 'vca-1', hidden: true } };
        const result = await runActionThroughEnvelope(action, 'Hide VCA track', 'vca-hide');

        expect(result).toMatchObject({ status: 'conflicted' });
        expect(JSON.stringify(result)).toContain('A VCA cannot be hidden');
        expect(readTrack('vca-1')?.hidden).toBe(false);
    });

    it('refuses oversize setTrackNotes that names the live notes on both the envelope and batch routes and leaves notes unchanged', async () => {
        trackStore.set({
            tracks: [
                TrackDummy.create({ id: 'master', name: 'Master', kind: 'master' }),
                TrackDummy.create({ id: 'track-1', notes: 'live' }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();

        const action: AppAction = {
            type: 'setTrackNotes',
            payload: { trackId: 'track-1', notes: 'x'.repeat(MAX_TRACK_NOTES_LENGTH + 1), expectedNotes: 'live' },
        };

        await expect(runActionThroughEnvelope(action, 'Set track notes', 'notes-oversize')).rejects.toThrow(
            'Command arguments may not include internal replay guards'
        );
        expect(readTrack('track-1')?.notes).toBe('live');

        const batchResult = await executeAppActionBatch([action]);
        expect(batchResult).toMatchObject({ status: 'conflicted' });
        expect(JSON.stringify(batchResult)).toContain(
            `Track notes are limited to ${MAX_TRACK_NOTES_LENGTH} characters`
        );
        expect(readTrack('track-1')?.notes).toBe('live');
    });

    it('refuses guarded hideTrack on the master track on both the envelope and batch routes and leaves master visible', async () => {
        const action: AppAction = {
            type: 'hideTrack',
            payload: { trackId: 'master', hidden: true, expectedHidden: false },
        };

        await expect(runActionThroughEnvelope(action, 'Hide master track', 'master-hide-guarded')).rejects.toThrow(
            'Command arguments may not include internal replay guards'
        );
        expect(readTrack('master')?.hidden).toBe(false);

        const batchResult = await executeAppActionBatch([action]);
        expect(batchResult).toMatchObject({ status: 'conflicted' });
        expect(JSON.stringify(batchResult)).toContain('The master track cannot be hidden');
        expect(readTrack('master')?.hidden).toBe(false);
    });

    it('refuses guarded out-of-range setTrackHeight on both the envelope and batch routes and leaves height unchanged', async () => {
        trackStore.set({
            tracks: [
                TrackDummy.create({ id: 'master', name: 'Master', kind: 'master' }),
                TrackDummy.create({ id: 'track-1', height: 80 }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();

        const action: AppAction = {
            type: 'setTrackHeight',
            payload: { trackId: 'track-1', height: 301, expectedHeight: 80 },
        };

        await expect(runActionThroughEnvelope(action, 'Set track height', 'height-out-of-range')).rejects.toThrow(
            'Command arguments may not include internal replay guards'
        );
        expect(readTrack('track-1')?.height).toBe(80);

        const batchResult = await executeAppActionBatch([action]);
        expect(batchResult).toMatchObject({ status: 'conflicted' });
        expect(JSON.stringify(batchResult)).toContain('Track height 301 is outside 30 to 300');
        expect(readTrack('track-1')?.height).toBe(80);
    });
});
