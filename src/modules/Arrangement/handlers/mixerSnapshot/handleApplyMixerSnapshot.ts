import { captureProjectRootIdentity } from '#/modules/CrdtDocument/stores';
import { createHandler } from '#/utils/createHandler';

import { restoreMixerChannels } from '../../useCases/mixerSnapshot/operations/restoreMixerChannels';
import { projectMixerSnapshotToLiveStrips } from '../../useCases/mixerSnapshot/projectMixerSnapshotToLiveStrips';
import { resolveMixerSnapshotRecall } from '../../useCases/mixerSnapshot/resolveMixerSnapshotRecall';

const conflictReason = 'Mixer channels changed after the snapshot was recalled';

export const handleApplyMixerSnapshot = createHandler<'applyMixerSnapshot'>({
    batchExecution: 'singleton',
    validate: () => false,
    validationRefusalReason: () => 'Mixer snapshots are recalled from the mixer.',
    materializeCommandArgumentsAt: 'execution',
    materializeCommandArguments: (action) => {
        if (action.payload.kind === 'recall') {
            const recall = resolveMixerSnapshotRecall(action);
            if (recall.kind === 'write') {
                action.payload = { kind: 'replay', expected: recall.expected, replacement: recall.replacement };
            }
        }
    },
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
            case 'write': {
                const rootIdentity = captureProjectRootIdentity();
                const trackIds = new Set(recall.replacement.map(({ trackId }) => trackId));
                const publish = () => {
                    if (captureProjectRootIdentity() === rootIdentity) {
                        projectMixerSnapshotToLiveStrips(trackIds);
                    }
                };
                restoreMixerChannels(recall.replacement);
                return { status: 'written', afterCommit: publish, afterAmbiguousCommit: publish };
            }
        }
    },
});
