import { type RuntimeAction, type RuntimeActionType } from '../models/RuntimeAction';

import { describeLevelRefusal } from './describeLevelRefusal';

export type RejectedAction = { type: RuntimeActionType; reason: string | null };

/** The actions `validateActions` dropped from `actions`, each with the level law's reason when it was the cause. */
export function listRejectedActions(
    actions: readonly RuntimeAction[],
    validated: readonly RuntimeAction[]
): RejectedAction[] {
    return actions
        .filter((action) => !validated.includes(action))
        .map((action) => ({ type: action.type, reason: describeLevelRefusal(action) }));
}
