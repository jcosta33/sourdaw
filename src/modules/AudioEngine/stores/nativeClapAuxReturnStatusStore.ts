import { createStore } from '#/infra/store/createStore';
import { type ClapAuxReturn } from '#/modules/Routing/events';
import { type readClapAuxReturnWitness } from '#/modules/Routing/stores';

export const invalidatedClapAuxReturnReason =
    'The CLAP instrument restarted or changed its output layout. Select an available output while stopped.';

type NativeClapAuxReturnStatus = {
    route: ClapAuxReturn;
    active: boolean;
    witness?: NonNullable<ReturnType<typeof readClapAuxReturnWitness>>;
    admission?: { engineIncarnation: string; batchesApplied: number; connectedBatch: number };
    disconnectState?: 'saving' | 'reconcile';
    reason: string | null;
};

type StatusesByBus = Readonly<Partial<Record<string, NativeClapAuxReturnStatus>>>;

export const nativeClapAuxReturnStatusStore = createStore<StatusesByBus>({ initialData: {} });

export function readNativeClapAuxReturnStatus(
    busId: string,
    statuses = nativeClapAuxReturnStatusStore.value
): NativeClapAuxReturnStatus | undefined {
    return statuses && Object.hasOwn(statuses, busId) ? statuses[busId] : undefined;
}

export function setNativeClapAuxReturnStatus(busId: string, status: NativeClapAuxReturnStatus | undefined): void {
    const current = nativeClapAuxReturnStatusStore.value;
    if (status) {
        nativeClapAuxReturnStatusStore.set({ ...current, [busId]: status });
        return;
    }
    const remaining = Object.entries(current ?? {}).filter(([id]) => id !== busId);
    nativeClapAuxReturnStatusStore.set(Object.fromEntries(remaining));
}

// The graph-session queue owns this pending bridge effect. An abandoned
// renderer handle alone does not stop the engine or fence a late request.
type RecordingExclusion = { unconfirmed: boolean };
let recordingExclusion: RecordingExclusion | undefined;

export function readNativeClapAuxReturnRecordingRefusal(): string | null {
    if (!recordingExclusion) {
        return null;
    }
    if (recordingExclusion.unconfirmed) {
        return 'The CLAP return disconnect could not be confirmed. Stop playback, then try recording again.';
    }
    return 'The CLAP return disconnect is in progress. Try recording again after the Bus input settles.';
}

function releaseRecordingExclusion(owner: RecordingExclusion): void {
    if (recordingExclusion === owner) {
        recordingExclusion = undefined;
    }
}

export function captureNativeClapAuxReturnRecordingRelease(): (() => void) | undefined {
    const owner = recordingExclusion;
    if (owner) {
        return () => releaseRecordingExclusion(owner);
    }
    return undefined;
}

export function excludeRecordingForNativeClapAuxReturnRemoval() {
    const reason = readNativeClapAuxReturnRecordingRefusal();
    if (reason) {
        throw new Error(reason);
    }
    const owner = { unconfirmed: false };
    recordingExclusion = owner;
    return {
        release: () => releaseRecordingExclusion(owner),
        markUnconfirmed: () => {
            owner.unconfirmed = true;
        },
    };
}
