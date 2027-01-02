import { commitRedoInverseCapture } from '#/modules/Command/useCases';
import { captureDurableDocumentWitness, captureProjectIdentity } from '#/modules/CrdtDocument/useCases';
import { removeSidechainRouteSnapshot } from '#/modules/Routing/useCases';
import {
    type AppAction,
    type DeviceOwnerIncarnation,
    type HandlerAfterCommit,
    type HandlerCommitValidation,
    type HandlerValidationContext,
} from '#/utils/handlerContract';

import { type SidechainRouteSnapshot } from '../../events/arrangementTrackSnapshots';
import { captureTrackRemovalRuntimeAuthority } from '../../useCases/captureTrackRemovalRuntimeAuthority';
import { captureDeviceSidechainHistory } from '../../useCases/device/captureDeviceSidechainHistory';
import { captureClipReplayPublication } from '../clip/captureClipReplayPublication';

import { withSidechainSoloReconciliation } from './withSidechainSoloReconciliation';

type RemoveDeviceAction = Extract<AppAction, { type: 'removeDevice' }>;
type RestoreDeviceAction = Extract<AppAction, { type: 'restoreDevice' }>;
type RemovalTarget = { track: { id: string }; device: { id: string } };
type SidechainRemovalPlan = {
    status: 'ready';
    commitValidation: HandlerCommitValidation | undefined;
    afterCommit: HandlerAfterCommit[];
    afterAmbiguousCommit: HandlerAfterCommit[];
    runtimeAuthority: ReturnType<typeof captureTrackRemovalRuntimeAuthority>;
};
type SidechainRemovalPreparation = SidechainRemovalPlan | { status: 'conflict'; reason?: string };
type PendingSidechainCapture =
    | {
          inverse: RestoreDeviceAction;
          guard: ReturnType<typeof captureDeviceSidechainHistory>;
          recordedRedo?: NonNullable<HandlerValidationContext['recordedRedo']>;
      }
    | { inverse: null; guard: null; recordedRedo: NonNullable<HandlerValidationContext['recordedRedo']> };

type Input = {
    action: RemoveDeviceAction;
    target: RemovalTarget;
    pending: PendingSidechainCapture | undefined;
    context: HandlerValidationContext | undefined;
    routes: readonly SidechainRouteSnapshot[];
};

function retiresLaterReplacement(action: AppAction, target: RemovalTarget): boolean {
    if (action.type === 'removeDevice') {
        return action.payload.deviceId === target.device.id;
    }
    if (action.type === 'restoreDevice') {
        return action.payload.deviceSnapshot.id === target.device.id;
    }
    if (action.type === 'removeTrack') {
        return action.payload.trackId === target.track.id;
    }
    return false;
}

function hasLaterReplacementAdd(target: RemovalTarget, context: HandlerValidationContext | undefined): boolean {
    if (!context) {
        return false;
    }
    let replacement = false;
    for (const action of context.actions.slice(context.actionIndex + 1)) {
        if (action.type === 'addDevice' && action.payload.deviceId === target.device.id) {
            replacement = action.payload.trackId === target.track.id;
            continue;
        }
        if (retiresLaterReplacement(action, target)) {
            replacement = false;
        }
    }
    return replacement;
}

function replacementOwnerRecorder(
    target: RemovalTarget,
    pending: PendingSidechainCapture | undefined,
    context: HandlerValidationContext | undefined
) {
    const inverse = pending?.inverse;
    if (!inverse || !hasLaterReplacementAdd(target, context)) {
        return undefined;
    }
    return (owner: DeviceOwnerIncarnation): void => {
        inverse.payload.replacementOwner = owner;
    };
}

function stageReplacementRedo(
    action: RemoveDeviceAction,
    target: RemovalTarget,
    pending: PendingSidechainCapture | undefined,
    context: HandlerValidationContext | undefined
): void {
    if (context?.replaysRecordedHistory !== true) {
        return;
    }
    if (context.executionMode === 'isolated-preview') {
        return;
    }
    if (!hasLaterReplacementAdd(target, context)) {
        return;
    }
    if (!pending?.inverse) {
        return;
    }
    const recorded = pending.recordedRedo;
    if (!recorded || !recorded.isCurrent()) {
        return;
    }
    const previous = recorded.inverseAction;
    if (previous?.type !== 'restoreDevice') {
        return;
    }
    if (previous.payload.removedOwner) {
        pending.inverse.payload.removedOwner = structuredClone(previous.payload.removedOwner);
    }
    commitRedoInverseCapture({
        phase: 'stage',
        action,
        inverseAction: pending.inverse,
        publicationAuthority: {
            captureIdentity: captureProjectIdentity,
            captureWitness: captureDurableDocumentWitness,
            captureOwnedPublication: captureClipReplayPublication,
        },
    });
}

function captureRemovalSidechainValidation(
    target: RemovalTarget,
    pending: PendingSidechainCapture | undefined,
    context: HandlerValidationContext | undefined
) {
    if (context?.executionMode === 'isolated-preview') {
        return undefined;
    }
    let guard = pending?.guard;
    if (!guard) {
        guard = captureDeviceSidechainHistory({ trackId: target.track.id, deviceId: target.device.id });
    }
    return guard(undefined, replacementOwnerRecorder(target, pending, context));
}

function stageSidechainRemovalEffects(
    routes: readonly SidechainRouteSnapshot[],
    commitValidation: HandlerCommitValidation | undefined
): SidechainRemovalPreparation {
    const runtimeAuthority = captureTrackRemovalRuntimeAuthority();
    const afterCommit: HandlerAfterCommit[] = [];
    const afterAmbiguousCommit: HandlerAfterCommit[] = [];
    for (const route of routes) {
        const removal = withSidechainSoloReconciliation(
            removeSidechainRouteSnapshot({ ...route, tap: route.tap ?? 'post-fader' })
        );
        if (removal.status !== 'written') {
            return { status: 'conflict' };
        }
        if (removal.afterCommit) {
            afterCommit.push(removal.afterCommit);
        }
        if (removal.afterAmbiguousCommit) {
            afterAmbiguousCommit.push(removal.afterAmbiguousCommit);
        }
    }
    return { status: 'ready', commitValidation, afterCommit, afterAmbiguousCommit, runtimeAuthority };
}

export function prepareStockSidechainRemoval({
    action,
    target,
    pending,
    context,
    routes,
}: Input): SidechainRemovalPreparation {
    const commitValidation = captureRemovalSidechainValidation(target, pending, context);
    if (commitValidation === null) {
        return { status: 'conflict' };
    }
    if (pending?.inverse) {
        pending.inverse.payload.sidechainRouteSnapshots = routes;
    }
    stageReplacementRedo(action, target, pending, context);
    return stageSidechainRemovalEffects(routes, commitValidation);
}
