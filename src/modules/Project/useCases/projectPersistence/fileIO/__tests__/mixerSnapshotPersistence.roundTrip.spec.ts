import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { registerProjectLifecycle } from '#/app/registerProjectLifecycle';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import { mixerSnapshotStore } from '#/modules/Arrangement/stores';
import { getMixerSnapshots } from '#/modules/Arrangement/useCases';

import { hydrateModuleStoresFromProjectData } from '../../helpers/hydrateModuleStoresFromProjectData';
import { isHydratableProjectData } from '../../helpers/isHydratableProjectData';
import { buildProjectData } from '../buildProjectData';

vi.mock('../../../arrangement/syncCurrentArrangementToStore', () => ({ syncCurrentArrangementToStore: vi.fn() }));

describe('mixer snapshot named project data', () => {
    beforeEach(() => {
        fillAudioEngineToken();
        registerProjectLifecycle();
        registerSupportingServicePorts();
        mixerSnapshotStore.set({ snapshots: [] });
    });

    it('writes and hydrates snapshots through the named JSON boundary, and opens old data empty', async () => {
        const snapshot = {
            id: 'verse',
            name: 'Verse',
            createdAt: 1,
            channels: [{ trackId: 'master', gain: 0.7, pan: -0.2, muted: true, soloed: false }],
        };
        mixerSnapshotStore.set({ snapshots: [snapshot] });
        const built = await buildProjectData();
        if (!built) {
            throw new Error('Expected the project to serialize');
        }
        const file = new File([JSON.stringify(built.data)], 'mixer-snapshot.sourdaw', { type: 'application/json' });
        const data: unknown = JSON.parse(await file.text());
        if (!isHydratableProjectData(data)) {
            throw new Error('Serialized project rejected');
        }
        mixerSnapshotStore.set({ snapshots: [] });
        hydrateModuleStoresFromProjectData(data);
        expect(getMixerSnapshots()).toEqual([snapshot]);
        delete data.mixerSnapshots;
        hydrateModuleStoresFromProjectData(data);
        expect(getMixerSnapshots()).toEqual([]);
    });
});
