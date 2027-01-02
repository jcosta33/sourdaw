import { type ClapAuxReturn } from '#/modules/Routing/events';
import { clapAuxReturnKey, readClapAuxReturnWitness } from '#/modules/Routing/stores';
import { readRecordingEngaged, transportStore } from '#/modules/Transport/stores';

import { type AudioGraphApplyResult, type AudioGraphCommandBatch } from '../../models/AudioGraphBackend';
import {
    excludeRecordingForNativeClapAuxReturnRemoval,
    readNativeClapAuxReturnStatus,
    setNativeClapAuxReturnStatus,
} from '../../stores/nativeClapAuxReturnStatusStore';

import { liveClapAuxReturnRemovalAdmissions, staleRemoval } from './liveClapAuxReturnRemovalAdmissions';
import { nativeLiveGraphSession, queueOnNativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { waitForNativeMonitorFence } from './waitForNativeMonitorFence';

type Status = NonNullable<ReturnType<typeof readNativeClapAuxReturnStatus>>;

const unconfirmedRemoval =
    'The CLAP return disconnect could not be confirmed. Stop, then play again to restore the saved Bus input.';
const unsavedRemoval =
    'The CLAP return disconnect could not be saved. Stop, then play again to restore the saved Bus input.';

type Receipt = {
    isCurrent: () => boolean;
    saved: () => void;
    unsaved: () => void;
};

type Removal = { outcome: 'disconnected'; receipt: Receipt } | { outcome: 'refused'; reason: string };

type Admission = NonNullable<Status['admission']>;
type LiveBackend = NonNullable<typeof nativeLiveGraphSession.backend>;
type BoundReturn = {
    route: ClapAuxReturn;
    status: Status;
    admission: Admission;
    backend: LiveBackend;
    ownsSession: () => boolean;
    ownsAdmission: () => boolean;
    stillSelected: () => boolean;
};

function ordinaryPlayback(): boolean {
    const transport = transportStore.value;
    return (
        nativeLiveGraphSession.rolling &&
        transport?.isPlaying === true &&
        !transport.punchInEnabled &&
        !readRecordingEngaged()
    );
}

function refused(reason: string): Removal {
    return { outcome: 'refused', reason };
}

function receiptForSave(bound: BoundReturn, currentProject: () => boolean): Receipt {
    const {
        route: { busId },
        status,
        ownsSession,
        stillSelected,
    } = bound;
    const saving = { ...status, active: false, reason: 'Saving the Bus input…', disconnectState: 'saving' } as const;
    setNativeClapAuxReturnStatus(busId, saving);
    function ownsSaving(): boolean {
        return ownsSession() && currentProject() && readNativeClapAuxReturnStatus(busId) === saving;
    }
    return {
        isCurrent: () => ownsSaving() && ordinaryPlayback() && stillSelected(),
        saved: () => {
            if (ownsSaving()) {
                setNativeClapAuxReturnStatus(busId, undefined);
            }
        },
        unsaved: () => {
            if (ownsSaving()) {
                publishReconciliation(bound, currentProject, unsavedRemoval);
            }
        },
    };
}

function publishReconciliation(bound: BoundReturn, currentProject: () => boolean, reason: string): void {
    const {
        route: { busId },
        status,
        admission,
        ownsSession,
    } = bound;
    const current = readNativeClapAuxReturnStatus(busId);
    if (ownsSession() && currentProject() && current?.admission === admission) {
        setNativeClapAuxReturnStatus(busId, { ...status, active: false, reason, disconnectState: 'reconcile' });
    }
}

type CallbackOutcome = { outcome: 'acknowledged' | 'unconfirmed' } | { outcome: 'refused'; reason: string };

async function awaitLiveRemoval(bound: BoundReturn, result: AudioGraphApplyResult): Promise<CallbackOutcome> {
    const {
        route: { busId },
        admission,
        ownsSession,
    } = bound;
    if (result.application === 'not-applied') {
        return { outcome: 'refused', reason: result.reason };
    }
    if (
        result.application !== 'applied' ||
        result.engineIncarnation !== admission.engineIncarnation ||
        typeof result.admittedBatch !== 'number' ||
        result.admittedBatch <= admission.connectedBatch
    ) {
        return { outcome: 'unconfirmed' };
    }
    const acknowledged = await waitForNativeMonitorFence(
        result,
        ownsSession,
        (position) =>
            Number.isSafeInteger(position.batchesApplied) &&
            position.batchesApplied >= 0 &&
            position.clapAuxReturnReadinessComplete === true &&
            !Object.hasOwn(position.clapAuxReturnReadiness ?? {}, busId)
    );
    return { outcome: acknowledged ? 'acknowledged' : 'unconfirmed' };
}

async function submitLiveRemoval(bound: BoundReturn, checkAdmission: () => string | null): Promise<CallbackOutcome> {
    const {
        route: { busId },
        admission,
        backend,
    } = bound;
    const kind = 'portName' in bound.route ? 'disconnect-vst3-aux-return' : 'disconnect-clap-aux-return';
    const batch = {
        schemaVersion: 1,
        commands: [
            {
                kind,
                busId,
                engineIncarnation: admission.engineIncarnation,
                connectedBatch: admission.connectedBatch,
            },
        ],
    } satisfies AudioGraphCommandBatch;
    const hold: { current?: ReturnType<typeof excludeRecordingForNativeClapAuxReturnRemoval> } = {};
    liveClapAuxReturnRemovalAdmissions.set(batch, () => {
        const reason = checkAdmission();
        if (reason) {
            throw new Error(reason);
        }
        hold.current = excludeRecordingForNativeClapAuxReturnRemoval();
    });
    try {
        const outcome = await awaitLiveRemoval(bound, await backend.apply(batch));
        if (outcome.outcome === 'unconfirmed') {
            hold.current?.markUnconfirmed();
        } else {
            hold.current?.release();
        }
        return outcome;
    } catch {
        hold.current?.markUnconfirmed();
        return { outcome: 'unconfirmed' };
    } finally {
        liveClapAuxReturnRemovalAdmissions.delete(batch);
    }
}

async function removeLiveReturn(
    bound: BoundReturn,
    currentProject: () => boolean,
    projectRefusal: () => string | null
): Promise<Removal> {
    function refusal(): string | null {
        return bound.ownsAdmission() ? projectRefusal() : staleRemoval;
    }
    const reason = refusal();
    if (reason) {
        return refused(reason);
    }
    const result = await submitLiveRemoval(bound, refusal);
    if (result.outcome === 'refused') {
        return refused(result.reason);
    }
    if (result.outcome === 'unconfirmed') {
        publishReconciliation(bound, currentProject, unconfirmedRemoval);
        return refused(unconfirmedRemoval);
    }
    if (refusal()) {
        publishReconciliation(bound, currentProject, unsavedRemoval);
        return refused(unsavedRemoval);
    }
    return { outcome: 'disconnected', receipt: receiptForSave(bound, currentProject) };
}

export function captureLiveClapAuxReturnRemoval(route: ClapAuxReturn, status: Status) {
    const { backend, rearmEpoch } = nativeLiveGraphSession;
    const { admission, witness } = status;
    if (
        !backend ||
        !status.active ||
        !admission ||
        !witness ||
        clapAuxReturnKey(status.route) !== clapAuxReturnKey(route)
    ) {
        return null;
    }
    function ownsSession(): boolean {
        return nativeLiveGraphSession.backend === backend && nativeLiveGraphSession.rearmEpoch === rearmEpoch;
    }
    function stillSelected(): boolean {
        return readClapAuxReturnWitness(route) === witness;
    }
    function ownsAdmission(): boolean {
        return (
            ownsSession() &&
            ordinaryPlayback() &&
            readNativeClapAuxReturnStatus(route.busId) === status &&
            stillSelected()
        );
    }
    if (!ownsAdmission()) {
        return null;
    }
    const bound = { route, status, admission, backend, ownsSession, ownsAdmission, stillSelected };
    return (currentProject: () => boolean, projectRefusal: () => string | null): Promise<Removal> =>
        queueOnNativeLiveGraphSession(() => removeLiveReturn(bound, currentProject, projectRefusal));
}
