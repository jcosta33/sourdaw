import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import {
    installTransactionalIndexedDb,
    type TransactionalIndexedDbInstallation,
} from '#/infra/testing/installTransactionalIndexedDb';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { executeAppAction } from '#/modules/Command/useCases';
import {
    captureProjectRevision,
    createCrdtProject,
    registerCrdtStorageRuntime,
    settlePendingProjectWritesAndCaptureRevision,
} from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { querySemanticProject } from '#/modules/Project/useCases';

import { applyYeastRuntimeProjection } from '../../engine/yeastRuntime';
import { setActiveYeastDevice, yeastStore } from '../../stores/yeastStore';
import { getYeastHandlers } from '../../useCases/getYeastHandlers';

vi.mock('../../engine/yeastRuntime', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../engine/yeastRuntime')>()),
    setYeastRuntimeProjection: vi.fn(),
    applyYeastRuntimeProjection: vi.fn(async () => {}),
    getYeastRuntimeStatus: () => 'ready',
    getYeastRuntimeError: () => undefined,
}));

describe('scoped Yeast paging during a pending write', () => {
    let indexedDb: TransactionalIndexedDbInstallation | null = null;
    beforeEach(async () => {
        fillAudioEngineToken();
        fillActionDispatchRegisteredPorts();
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        indexedDb = installTransactionalIndexedDb();
        clearHandlerRegistry();
        await createCrdtProject('Paging probe');
        projectStore.set({
            ...structuredClone(defaultProjectStoreState),
            projectId: '405e744b-dead-843a-9395-86fdcd66368c',
        });
        registerSupportingServicePorts();
        registerCrdtStorageRuntime();
        registerHandlerMap(getYeastHandlers());
        const tracks = ['a', 'b'].map((id) => {
            const track = createTrack({ id: `track-${id}`, name: id, kind: 'midi', withoutDefaultDevice: true });
            track.devices = [
                { id: `device-${id}`, name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} },
            ];
            return track;
        });
        setTrackStoreState({ ...structuredClone(defaultTrackState), tracks, selectedTrackId: 'track-a' });
        yeastStore.hydrate();
        setActiveYeastDevice('device-a');
        for (const deviceId of ['device-a', 'device-b']) {
            for (const processorId of ['one', 'two']) {
                await executeAppAction({
                    type: 'addYeastProcessor',
                    payload: { deviceId, processorId, type: 'chord', name: processorId },
                });
            }
        }
        settlePendingProjectWritesAndCaptureRevision();
    });
    afterEach(async () => {
        setActiveYeastDevice(null);
        configureAutomergeStoragePort(null);
        await indexedDb?.dispose();
        vi.unstubAllGlobals();
    });
    it('invalidates changed rack pages while another rack remains consistent', async () => {
        const query = {
            type: 'object' as const,
            filters: { kind: 'yeast-processor', parentId: 'device-a' },
            page: { limit: 1 },
        };
        const otherQuery = { ...query, filters: { ...query.filters, parentId: 'device-b' } };
        const first = querySemanticProject(query);
        const otherFirst = querySemanticProject(otherQuery);
        if (!first.nextCursor || !otherFirst.nextCursor) {
            throw new Error('Expected both rack cursors');
        }
        const secondInput = { ...query, page: { limit: 1, cursor: first.nextCursor } };
        const otherSecondInput = { ...otherQuery, page: { limit: 1, cursor: otherFirst.nextCursor } };
        const oldSecond = querySemanticProject(secondInput);
        const oldOtherSecond = querySemanticProject(otherSecondInput);
        expect(oldSecond.items[0]?.processorId).toBe('two');
        expect(oldOtherSecond.items[0]?.processorId).toBe('two');
        expect(querySemanticProject(secondInput).items).toEqual(oldSecond.items);
        const beforeRevision = captureProjectRevision();
        let release = () => {};
        const pendingProjection = new Promise<void>((resolve) => {
            release = resolve;
        });
        vi.mocked(applyYeastRuntimeProjection).mockClear();
        vi.mocked(applyYeastRuntimeProjection).mockImplementationOnce(() => pendingProjection);
        const pending = executeAppAction({
            type: 'setYeastProcessorParam',
            payload: { deviceId: 'device-a', processorId: 'two', paramId: 'strum_ms', value: 42 },
        });
        try {
            await vi.waitFor(() => expect(applyYeastRuntimeProjection).toHaveBeenCalled());
            expect(captureProjectRevision()).toBe(beforeRevision);
            expect(() => querySemanticProject(secondInput)).toThrow('Invalid or stale semantic query cursor');
            expect(querySemanticProject(otherSecondInput).items).toEqual(oldOtherSecond.items);
            const freshFirst = querySemanticProject(query);
            expect(freshFirst.revisionToken).toBe(first.revisionToken);
            expect(freshFirst.items).toEqual(first.items);
            if (!freshFirst.nextCursor) {
                throw new Error('Expected fresh rack cursor');
            }
            const freshSecond = querySemanticProject({ ...query, page: { limit: 1, cursor: freshFirst.nextCursor } });
            expect(freshSecond.items[0]).toMatchObject({
                processorId: 'two',
                parameters: expect.arrayContaining([
                    expect.objectContaining({ id: 'strum_ms', value: 42, valuePresent: true }),
                ]),
            });
            expect(trackStore.value?.selectedTrackId).toBe('track-a');
        } finally {
            release();
            await pending;
        }
        const settledRevision = settlePendingProjectWritesAndCaptureRevision();
        expect(settledRevision).not.toBe(beforeRevision);
        expect(() => querySemanticProject(secondInput)).toThrow('Invalid or stale semantic query cursor');
        const settledFirst = querySemanticProject(query);
        if (!settledFirst.nextCursor) {
            throw new Error('Expected settled rack cursor');
        }
        const settledSecond = querySemanticProject({ ...query, page: { limit: 1, cursor: settledFirst.nextCursor } });
        expect(settledSecond.items[0]).toMatchObject({
            processorId: 'two',
            parameters: expect.arrayContaining([
                expect.objectContaining({ id: 'strum_ms', value: 42, valuePresent: true }),
            ]),
        });
        expect(querySemanticProject(otherQuery).items).toEqual(otherFirst.items);
    });
});
