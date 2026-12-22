import { type ProjectContext } from '../../models/ProjectContext';
import { type ProposalProtectionFacts } from '../../models/ProposalGroundingBasis';
import { type LlmActionBridgeResult } from '../../transformers/llmActionBridge';

import { proposalCommandShape } from './proposalCommandShape';
import { proposalProtection } from './proposalProtection';

type Actions = LlmActionBridgeResult['actions'];

/** The first protected whole object an action touches. */
function findObject(
    actions: Actions,
    protectedObjects: ReadonlyArray<{ id: string; name: string }>,
    context: ProjectContext
): { id: string; name: string } | null {
    for (const action of actions) {
        const payload: unknown = 'payload' in action ? action.payload : undefined;
        const payloadRecord =
            typeof payload === 'object' && payload !== null ? Object.fromEntries(Object.entries(payload)) : {};
        const touched = new Set(proposalCommandShape.touchedObjectIds(action.type, payloadRecord, context));
        const hit = protectedObjects.find((object) => touched.has(object.id));
        if (hit !== undefined) {
            return hit;
        }
    }
    return null;
}

/** The first track whose protected operations an action performs. */
function findControl(
    actions: Actions,
    controls: ReadonlyArray<{ trackId: string; actionTypes: readonly string[]; exceptActionTypes?: readonly string[] }>,
    context: ProjectContext
): { id: string; name: string } | null {
    return proposalProtection.findChange(
        actions,
        {
            protectedUnchanged: [],
            protectedControls: controls.map(({ trackId, actionTypes, exceptActionTypes }) => {
                const control: ProposalProtectionFacts['protectedControls'][number] = {
                    trackId,
                    operations: [...actionTypes],
                };
                if (exceptActionTypes !== undefined) {
                    control.exceptOperations = [...exceptActionTypes];
                }
                return control;
            }),
        },
        context
    );
}

/** What a batch of actions changes among the protected objects and operations. */
export const changedProtections = { findControl, findObject } as const;
