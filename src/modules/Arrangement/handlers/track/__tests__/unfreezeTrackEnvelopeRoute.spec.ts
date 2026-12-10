import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

await vi.hoisted(async () => {
    const { createMockAudioContext, createMockAudioNode } = await import('#/helpers/__tests__/audioContext.mock');
    // The engine rebuilds a track's strip when its freeze state changes, which needs a context to build it on.
    vi.stubGlobal('AudioContext', createMockAudioContext);
    vi.stubGlobal('AudioWorkletNode', function MockAudioWorkletNode(this: object) {
        Object.assign(this, createMockAudioNode('audio-worklet'));
    });
});

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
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
    executeVersionedCommandBatchEnvelope,
    issueCommandApprovalBinding,
    migrateLegacyAppActionToVersionedCommandEnvelope,
    resetActionReplayAuthority,
    serializeVersionedCommandEnvelope,
    setActionHistoryMetadataPort,
} from '#/modules/Command/useCases';
import {
    captureProjectRevision,
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { trackStore } from '../../../stores/trackStore';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function readTrack(trackId: string) {
    return trackStore.value?.tracks.find((track) => track.id === trackId);
}

async function runUnfreezeThroughEnvelope(trackIds: readonly string[], key: string) {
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
    const commands = trackIds.map((trackId) =>
        serializeVersionedCommandEnvelope(
            migrateLegacyAppActionToVersionedCommandEnvelope({
                action: { type: 'unfreezeTrack', payload: { trackId } },
                normalizedProjectRevision: baseRevision,
            })
        )
    );
    const batch = compileVersionedCommandBatchEnvelope({
        baseRevision,
        batchId: `batch-${key}`,
        commands,
        intent: 'Unfreeze a track',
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

describe('unfreezeTrack through the versioned envelope route', () => {
    beforeEach(() => {
        Container.clear();
        vi.stubGlobal('navigator', {
            ...navigator,
            locks: {
                request: (_name: string, _options: LockOptions, task: () => unknown) => Promise.resolve(task()),
            },
        });
        configureCommandBatchIdempotency({ canExecute: () => true });
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('unfreeze track envelope route');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        trackStore.set({
            tracks: [
                TrackDummy.create({ id: 'master', name: 'Master', kind: 'master' }),
                TrackDummy.create({
                    id: 'frozen-track',
                    frozen: true,
                    frozenBufferId: 'freeze-1',
                    freezeState: { status: 'frozen', freezeId: 'freeze-1', frozenBufferId: 'freeze-1' },
                }),
                TrackDummy.create({ id: 'live-track' }),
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

    it('unfreezes a frozen track', async () => {
        const result = await runUnfreezeThroughEnvelope(['frozen-track'], 'frozen');

        expect(result).toMatchObject({ status: 'committed' });
        expect(readTrack('frozen-track')).toMatchObject({ frozen: false, freezeState: { status: 'unfrozen' } });
    });

    it.each([
        ['a track that is not frozen', 'live-track', 'is not frozen'],
        ['the master track, which cannot be frozen', 'master', 'is not frozen'],
    ])('refuses %s and writes nothing', async (_name, trackId, reason) => {
        const before = JSON.stringify(trackStore.value);

        const result = await runUnfreezeThroughEnvelope([trackId], `refuse-${trackId}`);

        expect(result).toMatchObject({ status: 'conflicted' });
        expect(JSON.stringify(result)).toContain(reason);
        expect(JSON.stringify(trackStore.value)).toBe(before);
    });

    it('rejects a track that does not exist at preflight and writes nothing', async () => {
        const before = JSON.stringify(trackStore.value);

        const result = await runUnfreezeThroughEnvelope(['ghost-track'], 'refuse-ghost-track');

        expect(result).toMatchObject({
            status: 'rejected',
            reason: 'Could not preflight unfreezeTrack: Track "ghost-track" does not exist',
        });
        expect(JSON.stringify(trackStore.value)).toBe(before);
    });

    it('refuses a second unfreeze of one track in a batch, planning against what the first leaves', async () => {
        const result = await runUnfreezeThroughEnvelope(['frozen-track', 'frozen-track'], 'twice');

        expect(result).toMatchObject({ status: 'conflicted' });
        expect(JSON.stringify(result)).toContain('is not frozen');
        expect(readTrack('frozen-track')).toMatchObject({ frozen: true, freezeState: { status: 'frozen' } });
    });
});
