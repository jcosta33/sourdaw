import { createHandler } from '#/utils/createHandler';

import { restoreMixerChannels } from '../../useCases/mixerSnapshot/operations/restoreMixerChannels';
import { resolveMixerSnapshotRecall } from '../../useCases/mixerSnapshot/resolveMixerSnapshotRecall';

const conflictReason = 'Mixer channels changed after the snapshot was recalled';

export const handleApplyMixerSnapshot = createHandler<'applyMixerSnapshot'>({
    batchExecution: 'singleton',
    validate: () => false,
    validationRefusalReason: () => 'Mixer snapshots are recalled from the mixer.',
    canReportConflict: true,
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: true,
    isNoop: (action) => resolveMixerSnapshotRecall(action).kind === 'no-write',
    describe: (action) => {
        const label = 'Recall mixer snapshot';
        const recall = resolveMixerSnapshotRecall(action);
        if (recall.kind !== 'write') {
            return { label, inverseAction: null };
        }

        const { expected, replacement } = recall;
        return {
            label,
            inverseAction: {
                type: 'applyMixerSnapshot',
                payload: { kind: 'replay', expected: replacement, replacement: expected },
            },
            redoAction: {
                type: 'applyMixerSnapshot',
                payload: { kind: 'replay', expected, replacement },
            },
        };
    },
    execute: (action) => {
        const recall = resolveMixerSnapshotRecall(action);
        switch (recall.kind) {
            case 'conflict':
                return { status: 'conflict', reason: conflictReason };
            case 'no-write':
                return { status: 'no-write' };
            case 'write':
                restoreMixerChannels(recall.replacement);
                return { status: 'written' };
        }
    },
});
