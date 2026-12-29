import { change, clone, save } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import {
    flushAutomergeStorageWrites,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { automergeRepository } from '#/modules/CrdtDocument/repositories/automergeRepository';
import { projectCrdtToStores } from '#/modules/CrdtDocument/useCases/projection/projectProjection';
import { registerCrdtStorageRuntime } from '#/modules/CrdtDocument/useCases/registerCrdtStorageRuntime';
import { decodeSdawFile } from '#/modules/CrdtDocument/useCases/sdawFileFormat/decodeSdawFile';
import { encodeSdawFile } from '#/modules/CrdtDocument/useCases/sdawFileFormat/encodeSdawFile';

import {
    readYeastRack,
    setActiveYeastDevice,
    writeYeastRackForDevice,
    yeastStore,
    type YeastProcessorInfo,
} from '../yeastStore';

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
        projectCrdtToStores({ resetProjections: true });
        trackStore.set({
            ...defaultTrackState,
            tracks: [createDeviceTrack(ACTIVE_DEVICE), createDeviceTrack(TARGET_DEVICE)],
            selectedTrackId: `track-${ACTIVE_DEVICE}`,
        });
        flushAutomergeStorageWrites();
        setActiveYeastDevice(ACTIVE_DEVICE);
        writeYeastRackForDevice(ACTIVE_DEVICE, [processor('active')]);
        writeYeastRackForDevice(TARGET_DEVICE, [processor('target')]);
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

        const pending = runWithAutomergeStorageTransaction(undefined, () => {
            writeYeastRackForDevice(TARGET_DEVICE, [{ ...processor('target'), bypassed: true }]);
        });
        automergeRepository.mergeRemoteDoc('root', save(peer));
        projectCrdtToStores();

        const expectedTarget = [{ ...processor('target'), name: 'Peer name', bypassed: true }];
        expect(readYeastRack(TARGET_DEVICE).processors).toEqual(expectedTarget);
        expect(yeastStore.value?.processors).toEqual([processor('active')]);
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
        expect(reopened.yeast.racks[ACTIVE_DEVICE]?.processors.active?.value).toEqual(processor('active'));
    });
});
