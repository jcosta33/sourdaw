import { type ActionHandler, type AppAction } from '#/utils/handlerContract';
import { matchesJsonFingerprint } from '#/utils/jsonSemanticEquality';

import { type AdjustmentLayer, adjustmentLayerStore } from '../../stores/adjustmentLayer';
import { commitAdjustmentLayerMutation } from '../../useCases/adjustmentLayer/commitAdjustmentLayerMutation';

import { handleAddAdjustmentRegion } from './handleAddAdjustmentRegion';
import { handleCreateAdjustmentLayer } from './handleCreateAdjustmentLayer';
import { handleMoveAdjustmentRegion } from './handleMoveAdjustmentRegion';
import { handleRemoveAdjustmentLayer } from './handleRemoveAdjustmentLayer';
import { handleRemoveAdjustmentRegion } from './handleRemoveAdjustmentRegion';
import { handleRestoreAdjustmentLayerMutation } from './handleRestoreAdjustmentLayerMutation';
import { handleSetLayerAffectedTracks } from './handleSetLayerAffectedTracks';
import { handleSetLayerFades } from './handleSetLayerFades';
import { handleSetLayerInsertionIndex } from './handleSetLayerInsertionIndex';
import { handleSetLayerMix } from './handleSetLayerMix';
import { handleSetLayerParameter } from './handleSetLayerParameter';
import { handleToggleAdjustmentLayer } from './handleToggleAdjustmentLayer';
import { isAddAdjustmentRegionSessionEntry, isRemoveAdjustmentRegionPayload } from './isAdjustmentLayerSessionEntry';

type AdjustmentLayerMutationAction = Extract<
    AppAction,
    {
        type:
            | 'createAdjustmentLayer'
            | 'removeAdjustmentLayer'
            | 'toggleAdjustmentLayer'
            | 'setLayerParameter'
            | 'setLayerMix'
            | 'addAdjustmentRegion'
            | 'removeAdjustmentRegion'
            | 'moveAdjustmentRegion'
            | 'setLayerFades'
            | 'setLayerAffectedTracks'
            | 'setLayerInsertionIndex';
    }
>;
type RestoreAdjustmentLayerMutationAction = Extract<AppAction, { type: 'restoreAdjustmentLayerMutation' }>;

const ADJUSTMENT_LAYER_CONFLICT_REASON = 'Adjustment-layer state changed after this action was committed';

const pendingInverseActions = new WeakMap<object, RestoreAdjustmentLayerMutationAction>();
const pendingRedoActions = new WeakMap<object, AdjustmentLayerMutationAction>();

function cloneLayer(layer: AdjustmentLayer): AdjustmentLayer {
    return {
        ...layer,
        parameters: layer.parameters.map((parameter) => ({ ...parameter })),
        affectedTrackIds: [...layer.affectedTrackIds],
        regions: layer.regions.map((region) => ({ ...region })),
    };
}

function createInverseAction(layers: AdjustmentLayer[]): RestoreAdjustmentLayerMutationAction {
    return {
        type: 'restoreAdjustmentLayerMutation',
        payload: {
            layers: layers.map(cloneLayer),
            expectedLayersFingerprint: '',
            freezeTransitions: [],
        },
    };
}

function hasExpectedLayersFingerprint(
    action: AdjustmentLayerMutationAction
): action is AdjustmentLayerMutationAction & { payload: { expectedLayersFingerprint: string } } {
    return 'expectedLayersFingerprint' in action.payload && action.payload.expectedLayersFingerprint !== undefined;
}

function withFreezeStaleness<Action extends AdjustmentLayerMutationAction>(
    handler: ActionHandler<Action>,
    options?: { attachRedoGuard?: boolean }
): ActionHandler<Action> {
    const attachRedoGuard = options?.attachRedoGuard ?? true;
    const wrapped: ActionHandler<Action> = {
        ...handler,
        undoable: true,
        describe: (action) => {
            const description = handler.describe(action);
            const beforeLayers = adjustmentLayerStore.value?.layers ?? [];
            const inverseAction = createInverseAction(beforeLayers);
            pendingInverseActions.set(action, inverseAction);
            if (!attachRedoGuard) {
                return { ...description, inverseAction };
            }
            const expectedLayersFingerprint = JSON.stringify(beforeLayers);
            const redoAction = {
                ...action,
                payload: {
                    ...action.payload,
                    expectedLayersFingerprint,
                },
            } as Action;
            pendingRedoActions.set(action, redoAction);
            return { ...description, inverseAction, redoAction };
        },
        execute: (action, context) => {
            if (
                attachRedoGuard &&
                hasExpectedLayersFingerprint(action) &&
                !matchesJsonFingerprint(
                    adjustmentLayerStore.value?.layers ?? [],
                    action.payload.expectedLayersFingerprint
                )
            ) {
                pendingInverseActions.delete(action);
                pendingRedoActions.delete(action);
                return { status: 'conflict', reason: ADJUSTMENT_LAYER_CONFLICT_REASON };
            }
            const inverseAction = pendingInverseActions.get(action);
            if (!inverseAction) {
                throw new Error(`Missing undo snapshot for ${action.type}`);
            }
            try {
                commitAdjustmentLayerMutation({
                    inverseAction,
                    mutation: () => {
                        const result = handler.execute(action, context);
                        if (result instanceof Promise) {
                            return result.then(() => undefined);
                        }
                        return undefined;
                    },
                });
                if (attachRedoGuard && action.type === 'createAdjustmentLayer' && action.payload.layerId) {
                    const pendingRedo = pendingRedoActions.get(action);
                    if (pendingRedo && pendingRedo.type === 'createAdjustmentLayer') {
                        pendingRedo.payload.layerId = action.payload.layerId;
                    }
                }
                return { status: 'written' };
            } finally {
                pendingInverseActions.delete(action);
                pendingRedoActions.delete(action);
            }
        },
    };
    if (attachRedoGuard) {
        wrapped.canReportConflict = true;
    }
    return wrapped;
}

const addAdjustmentRegionWithFreezeStaleness = withFreezeStaleness(handleAddAdjustmentRegion, {
    attachRedoGuard: false,
});
const removeAdjustmentRegionWithFreezeStaleness = withFreezeStaleness(handleRemoveAdjustmentRegion, {
    attachRedoGuard: false,
});

const addAdjustmentRegionHandler: ActionHandler<Extract<AppAction, { type: 'addAdjustmentRegion' }>> = {
    undoable: true,
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => handleAddAdjustmentRegion.canReapplyAfterDivergence?.(action) === true,
    validate: (action, context) => {
        if (!action.payload.expectedLayer || !action.payload.regionId) {
            return context.actions.length === 1;
        }
        return handleAddAdjustmentRegion.validate?.(action, context) ?? false;
    },
    describe: (action) => {
        if (action.payload.expectedLayer && action.payload.regionId) {
            return handleAddAdjustmentRegion.describe(action);
        }
        return addAdjustmentRegionWithFreezeStaleness.describe(action);
    },
    execute: (action, context) => {
        if (action.payload.expectedLayer && action.payload.regionId) {
            return handleAddAdjustmentRegion.execute(action, context);
        }
        return addAdjustmentRegionWithFreezeStaleness.execute(action, context);
    },
    validateSessionEntry: isAddAdjustmentRegionSessionEntry,
};

const removeAdjustmentRegionHandler: ActionHandler<Extract<AppAction, { type: 'removeAdjustmentRegion' }>> = {
    undoable: true,
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => handleRemoveAdjustmentRegion.canReapplyAfterDivergence?.(action) === true,
    validate: (action, context) => {
        if (!action.payload.expectedRegion) {
            return context.actions.length === 1;
        }
        return handleRemoveAdjustmentRegion.validate?.(action, context) ?? false;
    },
    describe: (action) => {
        if (action.payload.expectedRegion) {
            return handleRemoveAdjustmentRegion.describe(action);
        }
        return removeAdjustmentRegionWithFreezeStaleness.describe(action);
    },
    execute: (action, context) => {
        if (action.payload.expectedRegion) {
            return handleRemoveAdjustmentRegion.execute(action, context);
        }
        return removeAdjustmentRegionWithFreezeStaleness.execute(action, context);
    },
    validateSessionActionArguments: isRemoveAdjustmentRegionPayload,
};

export const adjustmentLayerHandlers = {
    createAdjustmentLayer: withFreezeStaleness(handleCreateAdjustmentLayer),
    removeAdjustmentLayer: withFreezeStaleness(handleRemoveAdjustmentLayer),
    toggleAdjustmentLayer: withFreezeStaleness(handleToggleAdjustmentLayer),
    setLayerParameter: withFreezeStaleness(handleSetLayerParameter),
    setLayerMix: withFreezeStaleness(handleSetLayerMix),
    addAdjustmentRegion: addAdjustmentRegionHandler,
    removeAdjustmentRegion: removeAdjustmentRegionHandler,
    moveAdjustmentRegion: withFreezeStaleness(handleMoveAdjustmentRegion),
    setLayerFades: withFreezeStaleness(handleSetLayerFades),
    setLayerAffectedTracks: withFreezeStaleness(handleSetLayerAffectedTracks),
    setLayerInsertionIndex: withFreezeStaleness(handleSetLayerInsertionIndex),
    restoreAdjustmentLayerMutation: handleRestoreAdjustmentLayerMutation,
};
