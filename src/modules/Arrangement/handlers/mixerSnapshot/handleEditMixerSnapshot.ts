import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { mixerSnapshotProjectRevisionStore } from '../../stores/mixerSnapshotProjectRevisionStore';
import { deleteMixerSnapshot } from '../../useCases/mixerSnapshot/operations/deleteMixerSnapshot';
import { getMixerSnapshots } from '../../useCases/mixerSnapshot/operations/getMixerSnapshots';
import { renameMixerSnapshot } from '../../useCases/mixerSnapshot/operations/renameMixerSnapshot';
import { saveMixerSnapshot } from '../../useCases/mixerSnapshot/operations/saveMixerSnapshot';

function markMixerSnapshotProjectWrite(): void {
    mixerSnapshotProjectRevisionStore.set((mixerSnapshotProjectRevisionStore.value ?? 0) + 1);
}

const mixerSnapshotEditLabels = {
    save: 'Save mixer snapshot',
    rename: 'Rename mixer snapshot',
    delete: 'Delete mixer snapshot',
} satisfies Record<Extract<AppAction, { type: 'editMixerSnapshot' }>['payload']['kind'], string>;

export const handleEditMixerSnapshot = createHandler<'editMixerSnapshot'>({
    batchExecution: 'singleton',
    validate: () => false,
    validationRefusalReason: () => 'Mixer snapshots are edited from the mixer.',
    undoable: false,
    describe: ({ payload }) => ({ label: mixerSnapshotEditLabels[payload.kind], inverseAction: null }),
    execute: ({ payload }) => {
        const snapshots = getMixerSnapshots();
        if (payload.kind === 'save') {
            if (saveMixerSnapshot(`Snapshot ${snapshots.length + 1}`) === null) {
                return { status: 'no-write' };
            }
        } else {
            const snapshot = snapshots.find(({ id }) => id === payload.snapshotId);
            if (!snapshot) {
                return { status: 'no-write' };
            }

            if (payload.kind === 'delete') {
                deleteMixerSnapshot(snapshot.id);
            } else {
                const name = payload.name.trim();
                if (!name || name === snapshot.name) {
                    return { status: 'no-write' };
                }
                renameMixerSnapshot(snapshot.id, name);
            }
        }

        return {
            status: 'written',
            afterCommit: markMixerSnapshotProjectWrite,
            afterAmbiguousCommit: markMixerSnapshotProjectWrite,
        };
    },
});
