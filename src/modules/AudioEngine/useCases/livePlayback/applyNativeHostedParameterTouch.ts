import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';

import {
    type AudioGraphApplyResult,
    type AudioGraphBackend,
    type AudioGraphHostedParameterTouchCommand,
    type NativeHostedParameterTouchReceipt,
} from '../../models/AudioGraphBackend';

import { isDeviceCarriedByNativeSession } from './isDeviceCarriedByNativeSession';
import { liveAutomationTargetKey } from './liveAutomationTargetKey';
import { nativeHostedTouchOwners, type NativeHostedTouchOwner } from './nativeHostedTouchOwners';
import { nativeLiveAutomationWriter } from './nativeLiveAutomationWriterState';
import { nativeLiveGraphSession, queueOnNativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { rearmNativeLiveAutomationWriterInPlace } from './rearmNativeLiveAutomationWriterInPlace';

type Outcome =
    | (NativeHostedParameterTouchReceipt & { engineIncarnation?: string; isCurrent?: () => boolean })
    | { disposition: 'refused' | 'unobserved'; reason: string };
type Applied = Extract<AudioGraphApplyResult, { application: 'applied' }>;
type Transition = {
    command: AudioGraphHostedParameterTouchCommand;
    key: string;
    owner: NativeHostedTouchOwner;
    previous: NativeHostedTouchOwner | undefined;
    authorityIsCurrent: () => boolean;
    sourceIsCurrent: () => boolean;
};

function sameGesture(owner: NativeHostedTouchOwner, command: AudioGraphHostedParameterTouchCommand): boolean {
    return (
        owner.command.instanceId === command.instanceId &&
        owner.command.generation === command.generation &&
        owner.command.gesture === command.gesture
    );
}

function refreshCurve(
    command: AudioGraphHostedParameterTouchCommand,
    receipt: Extract<NativeHostedParameterTouchReceipt, { disposition: 'applied' }>,
    admittedBatch: number | null
): void {
    const key = liveAutomationTargetKey(command.target);
    const pass = nativeLiveAutomationWriter.pass;
    const targets = pass?.targets ?? [];
    const loopTargets = pass?.loopTargets ?? [];
    for (const slot of [...targets, ...loopTargets]) {
        if (liveAutomationTargetKey(slot.target) === key) {
            slot.queued = [];
        }
    }
    rearmNativeLiveAutomationWriterInPlace({
        provenAfterBatch: admittedBatch,
        positionSeconds: receipt.frame / receipt.sampleRate,
    });
}

function restoreRefusedAcquire({ command, previous, key }: Transition): void {
    if (command.operation !== 'acquire') {
        return;
    }
    if (previous) {
        nativeHostedTouchOwners.set(key, previous);
    } else {
        nativeHostedTouchOwners.delete(key);
    }
}

function unobserved(owner: NativeHostedTouchOwner, reason: string): Outcome {
    owner.status = 'unobserved';
    return { disposition: 'unobserved', reason };
}

function matchesCallback(receipt: NativeHostedParameterTouchReceipt, command: AudioGraphHostedParameterTouchCommand) {
    return (
        receipt.instanceId === command.instanceId &&
        receipt.generation === command.generation &&
        receipt.gesture === command.gesture &&
        receipt.operation === command.operation
    );
}

function consumeRefusal(
    transition: Transition,
    result: Applied,
    receipt: Extract<NativeHostedParameterTouchReceipt, { disposition: 'refused' }>
): Outcome {
    const { command, owner, key } = transition;
    restoreRefusedAcquire(transition);
    if (
        command.operation === 'release' &&
        receipt.ownership === 'none' &&
        nativeHostedTouchOwners.get(key) === owner
    ) {
        nativeHostedTouchOwners.delete(key);
        nativeLiveAutomationWriter.pendingRearm = { provenAfterBatch: result.admittedBatch ?? null };
    }
    return receipt;
}

function completeApplied(
    transition: Transition,
    result: Applied,
    receipt: Extract<NativeHostedParameterTouchReceipt, { disposition: 'applied' }>
): Outcome {
    const { command, owner, key, sourceIsCurrent } = transition;
    if (!sourceIsCurrent()) {
        return unobserved(owner, 'The hosted Touch callback belongs to a retired source');
    }
    owner.status = 'held';
    owner.incarnation = result.engineIncarnation;
    if (command.operation === 'release') {
        const current = nativeHostedTouchOwners.get(key);
        if (current === undefined || current === owner) {
            nativeHostedTouchOwners.delete(key);
            refreshCurve(command, receipt, result.admittedBatch ?? null);
        }
    } else if (command.operation === 'acquire') {
        refreshCurve(command, receipt, result.admittedBatch ?? null);
    }
    return {
        ...receipt,
        engineIncarnation: result.engineIncarnation,
        isCurrent: () => owner.isCurrent() && nativeHostedTouchOwners.get(key) === owner && owner.status === 'held',
    };
}

function consumeCallback(transition: Transition, result: Applied): Outcome {
    const { command, owner, authorityIsCurrent } = transition;
    const receipt = result.hostedParameterTouches?.[0];
    if (!receipt || !matchesCallback(receipt, command) || !result.engineIncarnation) {
        return unobserved(owner, 'Hosted Touch callback does not match its native owner');
    }
    const sameEngine = owner.incarnation === undefined || owner.incarnation === result.engineIncarnation;
    if (!authorityIsCurrent() || !sameEngine) {
        return unobserved(owner, 'The hosted Touch callback belongs to a retired engine');
    }
    if (receipt.disposition === 'unobserved') {
        return unobserved(owner, receipt.reason);
    }
    if (receipt.disposition === 'refused') {
        return consumeRefusal(transition, result, receipt);
    }
    return completeApplied(transition, result, receipt);
}

async function dispatchTransition(transition: Transition, backend: AudioGraphBackend): Promise<Outcome> {
    let result: AudioGraphApplyResult;
    try {
        result = await backend.apply({ schemaVersion: 1, commands: [transition.command] });
    } catch (error) {
        return unobserved(transition.owner, `Hosted Touch callback could not be observed: ${String(error)}`);
    }
    if (result.application === 'not-applied' && !result.admissionUnknown) {
        restoreRefusedAcquire(transition);
        return { disposition: 'refused', reason: result.reason };
    }
    if (result.application !== 'applied') {
        return unobserved(transition.owner, 'Hosted Touch admission has no observed callback transition');
    }
    return consumeCallback(transition, result);
}

function mayDispatch(
    command: AudioGraphHostedParameterTouchCommand,
    authorityIsCurrent: () => boolean,
    sourceIsCurrent: () => boolean
): boolean {
    return (
        authorityIsCurrent() &&
        sourceIsCurrent() &&
        (command.operation === 'release' || nativeLiveGraphSession.rolling) &&
        isDeviceCarriedByNativeSession(command.target.trackId, command.target.deviceId, 'signal-path')
    );
}

export function applyNativeHostedParameterTouch(
    command: AudioGraphHostedParameterTouchCommand,
    sourceIsCurrent: () => boolean
): Promise<Outcome> {
    const backend = nativeLiveGraphSession.backend;
    const epoch = nativeLiveGraphSession.rearmEpoch;
    const root = captureProjectRootIdentity();
    function authorityIsCurrent(): boolean {
        return (
            backend !== null &&
            nativeLiveGraphSession.backend === backend &&
            nativeLiveGraphSession.rearmEpoch === epoch &&
            captureProjectRootIdentity() === root
        );
    }

    return queueOnNativeLiveGraphSession(async (): Promise<Outcome> => {
        if (!backend || !mayDispatch(command, authorityIsCurrent, sourceIsCurrent)) {
            return {
                disposition: 'refused',
                reason: 'The hosted Touch target is no longer carried by this rolling session',
            };
        }
        const key = liveAutomationTargetKey(command.target);
        const previous = nativeHostedTouchOwners.get(key);
        let owner: NativeHostedTouchOwner;
        if (command.operation === 'acquire') {
            owner = { command, status: 'pending', isCurrent: () => authorityIsCurrent() && sourceIsCurrent() };
            nativeHostedTouchOwners.set(key, owner);
        } else if (command.operation === 'release') {
            if (previous && sameGesture(previous, command)) {
                owner = previous;
            } else {
                owner = { command, status: 'unobserved', isCurrent: authorityIsCurrent };
            }
        } else {
            if (!previous || !previous.isCurrent() || !sameGesture(previous, command) || previous.status !== 'held') {
                return { disposition: 'refused', reason: 'The hosted Touch gesture no longer owns this parameter' };
            }
            owner = previous;
        }
        return dispatchTransition({ command, key, owner, previous, authorityIsCurrent, sourceIsCurrent }, backend);
    });
}
