import { change, clone, save } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { captureAgentProjectInspectionState } from '#/app/captureCommandBatchPreflightState';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import {
    flushAutomergeStorageWrites,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { readYeastRack, setActiveYeastDevice, yeastStore, type YeastProcessorInfo } from '#/modules/Yeast/stores';
import { setYeastProcessorParam } from '#/modules/Yeast/useCases';

import { automergeRepository } from '../../repositories/automergeRepository';
import { agentProjectInspectionPort } from '../agentProjectInspectionPort';
import { projectCrdtToStores } from '../projection/projectProjection';
import { registerCrdtStorageRuntime } from '../registerCrdtStorageRuntime';
import { decodeSdawFile } from '../sdawFileFormat/decodeSdawFile';
import { encodeSdawFile } from '../sdawFileFormat/encodeSdawFile';

const ACTIVE_DEVICE = 'device-active';
const TARGET_DEVICE = 'device-target';

type RootWithYeast = {
    yeast: {
        racks: Record<string, { processors: Record<string, { value: YeastProcessorInfo }> }>;
    };
};

function processor(id: string): YeastProcessorInfo {
    return { id, type: 'groove', name: id, bypassed: false };
}

function createDeviceTrack(deviceId: string) {
    const track = createTrack({
        id: `track-${deviceId}`,
        name: deviceId,
        kind: 'midi',
        withoutDefaultDevice: true,
    });
    return {
        ...track,
        devices: [{ id: deviceId, name: 'Yeast', type: 'yeast' as const, bypassed: false, parameterValues: {} }],
    };
}

describe('Yeast non-active rack save and reopen', () => {
    beforeEach(() => {
        automergeRepository.reset();
        automergeRepository.createProject('Yeast save and reopen');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        agentProjectInspectionPort.setProvider(captureAgentProjectInspectionState);
        projectCrdtToStores({ resetProjections: true });
        trackStore.set({
            ...defaultTrackState,
            tracks: [createDeviceTrack(ACTIVE_DEVICE), createDeviceTrack(TARGET_DEVICE)],
            selectedTrackId: `track-${ACTIVE_DEVICE}`,
        });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(ACTIVE_DEVICE);
        yeastStore.set({ processors: [processor('active')], uiLevel: 1 });
        setActiveYeastDevice(TARGET_DEVICE);
        yeastStore.set({ processors: [processor('target')], uiLevel: 1 });
        setActiveYeastDevice(ACTIVE_DEVICE);
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        setActiveYeastDevice(null);
        automergeRepository.reset();
        trackStore.set(defaultTrackState);
    });

    it('saves the rebased pending edit and the peer field on the non-active rack', async () => {
        const original = automergeRepository.getDoc<RootWithYeast>('root');
        if (!original) {
            throw new Error('Expected the project root');
        }
        const peer = change(clone(original), (draft) => {
            const entity = draft.yeast.racks[TARGET_DEVICE]?.processors.target;
            if (!entity) {
                throw new Error('Expected the target processor');
            }
            entity.value.name = 'Peer name';
        });

        const pending = runWithAutomergeStorageTransaction(undefined, () =>
            setYeastProcessorParam(TARGET_DEVICE, 'target', { name: 'depth', value: 0.75 })
        );
        if (pending.status === 'threw') {
            throw pending.error;
        }
        await pending.value;

        function expectUncommittedDepth(): void {
            const root = automergeRepository.getDoc<RootWithYeast>('root');
            const target = root?.yeast.racks[TARGET_DEVICE]?.processors.target;
            if (!target) {
                throw new Error('Expected the target processor in the project root');
            }
            expect(target.value.params?.depth).toBeUndefined();
        }

        expectUncommittedDepth();
        automergeRepository.mergeRemoteDoc('root', save(peer));
        projectCrdtToStores();

        const expectedTarget = [{ ...processor('target'), name: 'Peer name', params: { depth: 0.75 } }];
        expect(readYeastRack(TARGET_DEVICE).processors).toEqual(expectedTarget);
        expect(yeastStore.value?.processors).toEqual([processor('active')]);
        expectUncommittedDepth();
        pending.commit();
        flushAutomergeStorageWrites();

        const bytes = encodeSdawFile(automergeRepository.saveAll());
        const bundle = decodeSdawFile(bytes);
        expect(await automergeRepository.loadAll({ bundle, shouldCommit: () => true })).toBe(true);
        projectCrdtToStores({ resetProjections: true });

        expect(readYeastRack(TARGET_DEVICE).processors).toEqual(expectedTarget);
        expect(yeastStore.value?.processors).toEqual([processor('active')]);

        const reopened = automergeRepository.getDoc<RootWithYeast>('root');
        if (!reopened) {
            throw new Error('Expected the reopened project root');
        }
        expect(reopened.yeast.racks[TARGET_DEVICE]?.processors.target?.value).toEqual(expectedTarget[0]);
        expect(reopened.yeast.racks[ACTIVE_DEVICE]?.processors.active?.value).toEqual({
            ...processor('active'),
            params: {},
        });
    });
});
