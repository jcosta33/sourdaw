import { createHandler } from '#/utils/createHandler';

import { mixerSnapshotProjectRevisionStore } from '../../stores/mixerSnapshotProjectRevisionStore';
import { deleteMixerSnapshot } from '../../useCases/mixerSnapshot/operations/deleteMixerSnapshot';
import { getMixerSnapshots } from '../../useCases/mixerSnapshot/operations/getMixerSnapshots';
import { renameMixerSnapshot } from '../../useCases/mixerSnapshot/operations/renameMixerSnapshot';
import { saveMixerSnapshot } from '../../useCases/mixerSnapshot/operations/saveMixerSnapshot';

function markMixerSnapshotProjectWrite(): void {
    mixerSnapshotProjectRevisionStore.set((mixerSnapshotProjectRevisionStore.value ?? 0) + 1);
}

export const handleEditMixerSnapshot = createHandler<'editMixerSnapshot'>({
    batchExecution: 'singleton',
    validate: () => false,
    validationRefusalReason: () => 'Mixer snapshots are edited from the mixer.',
    undoable: false,
    describe: ({ payload }) => {
        switch (payload.kind) {
            case 'save':
                return { label: 'Save mixer snapshot', inverseAction: null };
            case 'rename':
                return { label: 'Rename mixer snapshot', inverseAction: null };
            case 'delete':
                return { label: 'Delete mixer snapshot', inverseAction: null };
        }
    },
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
