import { afterEach, describe, expect, it } from 'vitest';

import { defaultProjectStoreState, projectStore } from '../../../stores/projectStore';
import { getProjectSnapshotKey } from '../../projectPersistence/getProjectSnapshotKey';
import { recentProjectsStorage } from '../helpers';
import { isOpenProjectKey } from '../isOpenProjectKey';

const OPEN_CREATED_AT = 1_700_000_000_000;
const OPEN_PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const SAVED_PROJECT_ID = '22222222-2222-4222-8222-222222222222';

describe('isOpenProjectKey', () => {
    afterEach(() => {
        projectStore.set(structuredClone(defaultProjectStoreState));
        recentProjectsStorage.clear();
    });

    it('names the open project by its created-at snapshot key when projectId matches', () => {
        projectStore.set({
            ...structuredClone(defaultProjectStoreState),
            createdAt: OPEN_CREATED_AT,
            projectId: OPEN_PROJECT_ID,
        });

        expect(isOpenProjectKey(getProjectSnapshotKey(OPEN_CREATED_AT), OPEN_PROJECT_ID)).toBe(true);
    });

    it('names the open project by its created-at snapshot key for a legacy entry without projectId', () => {
        projectStore.set({
            ...structuredClone(defaultProjectStoreState),
            createdAt: OPEN_CREATED_AT,
            projectId: OPEN_PROJECT_ID,
        });

        expect(isOpenProjectKey(getProjectSnapshotKey(OPEN_CREATED_AT))).toBe(true);
    });

    it('rejects a distinct saved project sharing createdAt when entry projectId differs', () => {
        projectStore.set({
            ...structuredClone(defaultProjectStoreState),
            createdAt: OPEN_CREATED_AT,
            projectId: OPEN_PROJECT_ID,
        });

        expect(isOpenProjectKey(getProjectSnapshotKey(OPEN_CREATED_AT), SAVED_PROJECT_ID)).toBe(false);
    });

    it('rejects a distinct saved project sharing createdAt via the stored recent entry', () => {
        const key = getProjectSnapshotKey(OPEN_CREATED_AT);
        projectStore.set({
            ...structuredClone(defaultProjectStoreState),
            createdAt: OPEN_CREATED_AT,
            projectId: OPEN_PROJECT_ID,
        });
        recentProjectsStorage.set([
            {
                name: 'Saved Project',
                key,
                updatedAt: OPEN_CREATED_AT + 100,
                projectId: SAVED_PROJECT_ID,
            },
        ]);

        expect(isOpenProjectKey(key)).toBe(false);
    });

    it('rejects a different project, which still opens', () => {
        projectStore.set({ ...structuredClone(defaultProjectStoreState), createdAt: OPEN_CREATED_AT });

        expect(isOpenProjectKey(getProjectSnapshotKey(1_700_000_000_001))).toBe(false);
    });

    it('rejects every key while no project is open', () => {
        projectStore.set(null);

        expect(isOpenProjectKey(getProjectSnapshotKey(0))).toBe(false);
    });
});
