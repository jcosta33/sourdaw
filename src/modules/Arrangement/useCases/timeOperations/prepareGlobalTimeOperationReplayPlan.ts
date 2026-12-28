import { type GlobalTimeReplayPlan } from '../../models/GlobalTimeReplayPlan';

import { executeGlobalTimeOperation } from './executeGlobalTimeOperation';
import { type GlobalTimeOperation } from './globalTimeOperationInput';

/** Plans the identities a time edit would mint without writing project state. */
export function prepareGlobalTimeOperationReplayPlan(operation: GlobalTimeOperation): GlobalTimeReplayPlan | null {
    return executeGlobalTimeOperation({ operation }, 'prepare').replayPlan;
}
