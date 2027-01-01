import { logger } from '#/infra/logger/appLogger';

import { type LevainBankSummary } from '../../models/LevainBankSummary';
import { type MicPositionType } from '../../models/LevainPatch';
import { setLoadedBank } from '../../stores/levainStore';

import type {
    LevainBridgeDeps,
    LevainSampleLoadOutcome,
    RegistrationProgressObserver,
} from './levainBridgeRegistration';

type SampleLoadOperation = {
    controller: AbortController;
    completion: Promise<LevainSampleLoadOutcome>;
    successor?: SampleLoadOperation;
};

type CommittedBank = {
    sequence: number;
    /** The node that committed it: a newer node under the same device id holds none of it. */
    port: MessagePort;
    micPositions: readonly (MicPositionType | null)[];
    summary: LevainBankSummary | null;
};

type LatestLoad = {
    sequence: number;
    settled: boolean;
    summary: LevainBankSummary | null;
};

type SampleLoadRegistration = {
    activePort: (deviceId: string) => MessagePort | undefined;
    isDeviceActive: (deviceId: string) => boolean;
    progressObserver: (deviceId: string) => RegistrationProgressObserver | undefined;
    onBankCommitted?: (deviceId: string, micPositions: readonly (MicPositionType | null)[]) => void;
};

type LevainSampleLoadState = {
    deps: LevainBridgeDeps;
    registration: SampleLoadRegistration;
    // Per-device load cancellation. A new instrument load for a device aborts
    // the previous one so the last-started load — not the last-finishing one —
    // wins the worklet zone map and the UI progress.
    loadOperations: Map<string, SampleLoadOperation>;
    // Per-device record of the bank the engine last actually committed.
    // `publishLoadedBank` is the only reader — it derives the panel's
    // `loadedMicPositions` and `loadedBank` from this plus `latestLoadState`
    // rather than from any single settlement. `sequence` orders commits across overlapping
    // loads so a late-resolving earlier load can never clobber a later one's
    // commit — see `recordCommittedBank`. Unregistering the device deletes
    // its entry: a re-registration starts with no committed bank.
    committedBanks: Map<string, CommittedBank>;
    // Per-device bookkeeping for whichever load started most recently, whether
    // it has settled (resolved or rejected) yet and which recordings it reads.
    // `publishLoadedBank` reads this to decide between clearing the panel's
    // rows (unsettled) and showing the committed bank (settled). Unregistering
    // the device deletes its entry.
    latestLoadState: Map<string, LatestLoad>;
    nextLoadSequence: number;
};

// A resolved bank from `autoLoadLevainSamples` always means the worklet's
// handshake already committed it in the engine (see
// `loadInstrumentFromManifest`'s `sampleBankLoaded` message), even when
// the caller's own signal aborted afterward because a newer load
// superseded it. Record that commitment whenever the registration that
// started the load is still the device's current one — see the call
// site's `activePort` check, which stops a load whose device was
// unregistered (and possibly re-registered under the same id) before its
// reply arrived from resurrecting a dead node's bank. Never let an
// earlier-started load's late resolution overwrite a later one's —
// `sequence` is assigned once per call to `loadSamplesForInstrument`, in
// start order, so the guard below is a last-committed-wins check on
// start order rather than resolution order.
function recordCommittedBank(state: LevainSampleLoadState, deviceId: string, bank: CommittedBank): void {
    const existing = state.committedBanks.get(deviceId);
    if (existing && existing.sequence >= bank.sequence) {
        return;
    }
    state.committedBanks.set(deviceId, bank);
}

// Marks `sequence`'s load settled if it is still the device's
// most-recently-started one, and reports whether it was. A superseded
// load's own settlement never gets to flip this — the successor that
// superseded it already owns (or still holds) the flag.
function markLoadSettledIfCurrent(state: LevainSampleLoadState, deviceId: string, sequence: number): boolean {
    const latest = state.latestLoadState.get(deviceId);
    if (!latest || latest.sequence !== sequence) {
        return false;
    }
    latest.settled = true;
    return true;
}

/** The bank the device's current node sounds: the last one it committed. */
function soundingBank(state: LevainSampleLoadState, deviceId: string): CommittedBank | undefined {
    const committed = state.committedBanks.get(deviceId);
    if (committed?.port !== state.registration.activePort(deviceId)) {
        return undefined;
    }
    return committed;
}

// The single writer of the panel's `loadedMicPositions` and `loadedBank`:
// every other call site in this bridge goes through this. No-ops for an
// unregistered device (`unregisterLevainDevice` already dropped its records).
// While the device's most-recently-started load has not yet settled, the
// panel must show no mic rows — reading the committed bank's here instead
// would offer the *previous* bank's controls during a new load. The picture is
// of what sounds: the committed bank, until the engine commits another. Only
// with none committed does it show the recordings a load has announced.
function publishLoadedBank(state: LevainSampleLoadState, deviceId: string): void {
    if (!state.registration.isDeviceActive(deviceId)) {
        return;
    }
    const latest = state.latestLoadState.get(deviceId);
    const sounding = soundingBank(state, deviceId);
    let micPositions: CommittedBank['micPositions'] | null = null;
    let filling: LevainBankSummary | null = null;
    if (latest?.settled) {
        micPositions = sounding?.micPositions ?? null;
    } else if (latest) {
        filling = latest.summary;
    }

    state.deps.setLoadedMicPositions(deviceId, micPositions);
    if (sounding) {
        setLoadedBank(deviceId, sounding.summary, true);
        return;
    }
    setLoadedBank(deviceId, filling, false);
}

// Only the load that started last may put its recordings on the panel.
function announceLoadingBank(
    state: LevainSampleLoadState,
    deviceId: string,
    sequence: number,
    summary: LevainBankSummary
): void {
    const latest = state.latestLoadState.get(deviceId);
    if (!latest || latest.sequence !== sequence) {
        return;
    }
    latest.summary = summary;
    publishLoadedBank(state, deviceId);
}

async function followCurrentSampleLoad(operation: SampleLoadOperation): Promise<LevainSampleLoadOutcome> {
    let current = operation;
    let outcome = await current.completion;
    while (outcome === 'cancelled' && current.successor) {
        current = current.successor;
        outcome = await current.completion;
    }
    return outcome;
}

function registerSampleLoadOperation(
    state: LevainSampleLoadState,
    deviceId: string,
    controller: AbortController,
    observedLoad: Promise<LevainSampleLoadOutcome>
): SampleLoadOperation {
    const { promise: aborted, resolve: resolveAborted } = Promise.withResolvers<LevainSampleLoadOutcome>();
    function onAbort(): void {
        resolveAborted('cancelled');
    }
    controller.signal.addEventListener('abort', onAbort, { once: true });
    const completion = Promise.race([observedLoad, aborted]).finally(() => {
        controller.signal.removeEventListener('abort', onAbort);
    });
    const operation: SampleLoadOperation = { controller, completion };
    const previous = state.loadOperations.get(deviceId);
    if (previous) {
        previous.successor = operation;
        previous.controller.abort();
    }
    state.loadOperations.set(deviceId, operation);
    void completion.then(() => {
        if (state.loadOperations.get(deviceId) === operation) {
            state.loadOperations.delete(deviceId);
        }
        return undefined;
    });
    return operation;
}

function loadSamplesForInstrument(
    state: LevainSampleLoadState,
    deviceId: string,
    instrumentId: string
): Promise<LevainSampleLoadOutcome> {
    const target = state.deps.resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return Promise.resolve('cancelled');
    }

    const port = state.registration.activePort(deviceId);
    if (!port) {
        return Promise.resolve('failed');
    }

    // This is the only route that writes `loadedMicPositions`: the
    // offline export route drives the same loader with the live device's
    // id and must never touch the live panel's rows (see
    // `autoLoadLevainSamples`'s own comment). A new load starting
    // immediately invalidates whatever bank the panel last showed — the
    // Stage card must stop rendering the previous bank's mic rows while
    // this one is in flight, not carry them over stale.
    const sequence = ++state.nextLoadSequence;
    state.latestLoadState.set(deviceId, { sequence, settled: false, summary: null });
    publishLoadedBank(state, deviceId);

    const controller = new AbortController();
    // Kept even once superseded: the engine may still commit this load's bank.
    let summary: LevainBankSummary | null = null;
    const sampleLoad = state.deps.autoLoadLevainSamples(deviceId, port, instrumentId, controller.signal, (progress) => {
        if (typeof progress !== 'number' && progress.type === 'bank') {
            summary = progress.summary;
            announceLoadingBank(state, deviceId, sequence, progress.summary);
            return;
        }
        const observer = state.registration.progressObserver(deviceId);
        if (
            observer?.port !== port ||
            controller.signal.aborted ||
            state.latestLoadState.get(deviceId)?.sequence !== sequence
        ) {
            return;
        }
        observer.report(sequence, progress);
    });
    const observedLoad = sampleLoad.then<LevainSampleLoadOutcome, LevainSampleLoadOutcome>(
        (micPositions) => {
            // A resolved (non-null) bank is already committed in the
            // engine regardless of whether this load has since been
            // superseded — record it so a later rejection can restore it,
            // but only while `port` is still this device's current
            // registration: a device unregistered (and possibly
            // re-registered under the same id) before this reply arrived
            // must not resurrect a dead node's bank.
            if (micPositions && state.registration.activePort(deviceId) === port) {
                recordCommittedBank(state, deviceId, { sequence, port, micPositions, summary });
            }
            markLoadSettledIfCurrent(state, deviceId, sequence);
            // A resolution always republishes — even superseded, it may
            // have just changed the committed bank a later rejection
            // reads back.
            publishLoadedBank(state, deviceId);
            if (micPositions && state.registration.activePort(deviceId) === port && !controller.signal.aborted) {
                state.registration.onBankCommitted?.(deviceId, micPositions);
            }
            // A superseding load already owns the UI; don't claim ready over it.
            if (controller.signal.aborted) {
                return 'cancelled';
            }
            return 'ready';
        },
        (error) => {
            // A rejection only republishes when this load is still the
            // device's most-recently-started one: a superseded load's
            // rejection never commits anything and can't be the
            // most-recently-started load, so it has nothing new to
            // report — the successor that superseded it already owns
            // (or still holds) the publish.
            if (markLoadSettledIfCurrent(state, deviceId, sequence)) {
                publishLoadedBank(state, deviceId);
                const sounding = soundingBank(state, deviceId);
                if (sounding) {
                    state.registration.onBankCommitted?.(deviceId, sounding.micPositions);
                }
            }
            if (controller.signal.aborted) {
                return 'cancelled';
            }
            logger.warn(`[LevainBridge] Sample load failed for device ${deviceId}:`, error);
            return 'failed';
        }
    );
    return followCurrentSampleLoad(registerSampleLoadOperation(state, deviceId, controller, observedLoad));
}

function clearSampleLoad(state: LevainSampleLoadState, deviceId: string): void {
    state.loadOperations.get(deviceId)?.controller.abort();
    state.loadOperations.delete(deviceId);
    // The engine's committed bank for this device no longer exists once
    // the device itself is torn down; a re-registration starts fresh.
    state.committedBanks.delete(deviceId);
    state.latestLoadState.delete(deviceId);
}

/**
 * Owns the per-device sample-load operation chain and the committed-bank
 * records the panel's `loadedMicPositions` and `loadedBank` are derived from.
 */
export function createLevainSampleLoads(deps: LevainBridgeDeps, registration: SampleLoadRegistration) {
    const state: LevainSampleLoadState = {
        deps,
        registration,
        loadOperations: new Map(),
        committedBanks: new Map(),
        latestLoadState: new Map(),
        nextLoadSequence: 0,
    };

    return {
        startSampleLoad: (deviceId: string, instrumentId: string) =>
            loadSamplesForInstrument(state, deviceId, instrumentId),
        clearSampleLoad: (deviceId: string) => clearSampleLoad(state, deviceId),
        readRegistrySizes: () =>
            Object.freeze({
                loadOperations: state.loadOperations.size,
                committedBanks: state.committedBanks.size,
                latestLoadState: state.latestLoadState.size,
            }),
    };
}
