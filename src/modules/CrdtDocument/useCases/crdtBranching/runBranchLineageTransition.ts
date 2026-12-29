import { type DocId } from '../../models/CrdtDocumentTypes';
import { type BranchStoreState } from '../../stores/branchStore';
import { runCrdtPersistenceOperation } from '../runCrdtPersistenceOperation';

import { runBranchTransition } from './runBranchTransition';

type RunBranchLineageTransitionInput<TResult> = {
    affectedDocIds: DocId[];
    apply: () => { nextState?: BranchStoreState; result: TResult };
    from: string;
    preservesLivePlayback?: boolean;
    previousState: BranchStoreState;
    stopTransportBeforeRollback?: () => Promise<void>;
    to: string;
};

export function runBranchLineageTransition<TResult>({
    affectedDocIds,
    apply,
    from,
    preservesLivePlayback,
    previousState,
    stopTransportBeforeRollback,
    to,
}: RunBranchLineageTransitionInput<TResult>): Promise<TResult> {
    return runBranchTransition({
        affectedDocIds,
        apply,
        preservesLivePlayback,
        previousState,
        stopTransportBeforeRollback,
        persistenceOperation: () => runCrdtPersistenceOperation({ type: 'root-lineage-transition', from, to }),
    });
}
