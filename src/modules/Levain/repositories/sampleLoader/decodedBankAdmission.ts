import { logger } from '#/infra/logger/appLogger';

import {
    decodedBankResourceSupport,
    type BankAdmission,
    type BankEntry,
    type DecodedBankResourceState,
    type DecodedSample,
    type LoadDecodedBankInput,
} from './decodedBankResourceState';

const { createAbortError } = decodedBankResourceSupport;

type AdmissionActivity = {
    admission: BankAdmission;
    activeToken?: symbol;
    includeAdmitted?: boolean;
    shipmentGroup?: symbol;
};

type AdmissionConsumer = {
    cohort: BankAdmission;
    token: symbol;
    signal: AbortSignal | undefined;
    released: boolean;
};

function listenerReceivesActivity(
    activity: AdmissionActivity,
    cohort: BankAdmission,
    token: symbol,
    listener: LoadDecodedBankInput['onProgress']
): boolean {
    if (!listener) {
        return false;
    }
    if (cohort !== activity.admission || activity.activeToken === undefined || token === activity.activeToken) {
        return true;
    }
    const membership = cohort.shipmentGroups.get(token);
    return (
        activity.shipmentGroup !== undefined &&
        membership?.group === activity.shipmentGroup &&
        !membership.signal?.aborted
    );
}

function notifyAdmissionActivity(state: DecodedBankResourceState, activity: AdmissionActivity): void {
    const { admission, activeToken, includeAdmitted = false } = activity;
    if (state.admittedBank !== admission || admission.controller.signal.aborted) {
        return;
    }
    const cohorts = activeToken || includeAdmitted ? [admission, ...state.bankQueue] : state.bankQueue;
    for (const cohort of cohorts) {
        if (cohort.controller.signal.aborted) {
            continue;
        }
        for (const [token, listener] of cohort.consumers) {
            if (!listener || !listenerReceivesActivity(activity, cohort, token, listener)) {
                continue;
            }
            try {
                listener({ type: 'activity' });
            } catch (error) {
                cohort.consumers.set(token, undefined);
                logger.warn('Levain decoded-bank activity listener failed:', error);
            }
        }
    }
}

function drainBankQueue(state: DecodedBankResourceState): void {
    if (state.clearing || state.admittedBank?.consumers.size) {
        return;
    }
    state.admittedBank = null;
    while (state.bankQueue.length > 0) {
        const next = state.bankQueue.shift();
        if (!next || next.controller.signal.aborted || next.consumers.size === 0) {
            continue;
        }
        state.admittedBank = next;
        next.granted.resolve();
        notifyAdmissionActivity(state, { admission: next, includeAdmitted: true });
        return;
    }
}

function createAdmissionCohort(state: DecodedBankResourceState, key: string, baseKey: string): BankAdmission {
    let admission: BankAdmission | undefined | null = state.admittedBank;
    // Later same-key arrivals must queue once another cohort is waiting.
    if (admission?.key !== key || admission.controller.signal.aborted || state.bankQueue.length > 0) {
        admission = state.bankQueue.find((queued) => queued.key === key && !queued.controller.signal.aborted);
    }
    if (admission) {
        return admission;
    }
    admission = {
        key,
        baseKey,
        controller: new AbortController(),
        granted: Promise.withResolvers<void>(),
        consumers: new Map(),
        shipmentGroups: new Map(),
    };
    state.bankQueue.push(admission);
    return admission;
}

function addAdmissionConsumer(cohort: BankAdmission, input: LoadDecodedBankInput): AdmissionConsumer {
    const token = Symbol('Levain bank admission');
    let listener = input.onProgress;
    try {
        listener?.(0);
    } catch (error) {
        listener = undefined;
        logger.warn('Levain decoded-bank progress listener failed:', error);
    }
    cohort.consumers.set(token, listener);
    return { cohort, token, signal: input.signal, released: false };
}

function releaseAdmissionConsumer(state: DecodedBankResourceState, consumer: AdmissionConsumer): void {
    if (consumer.released) {
        return;
    }
    consumer.released = true;
    const { cohort, token } = consumer;
    cohort.shipmentGroups.delete(token);
    cohort.consumers.delete(token);
    if (cohort.consumers.size === 0 && state.admittedBank !== cohort) {
        const index = state.bankQueue.indexOf(cohort);
        if (index !== -1) {
            state.bankQueue.splice(index, 1);
        }
    }
    drainBankQueue(state);
}

function waitForAdmissionGrant(
    state: DecodedBankResourceState,
    cohort: BankAdmission,
    input: LoadDecodedBankInput
): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        function finish(error?: Error): void {
            input.signal?.removeEventListener('abort', onAbort);
            cohort.controller.signal.removeEventListener('abort', onAbort);
            if (error) {
                reject(error);
            } else {
                resolve();
            }
        }
        function onAbort(): void {
            finish(createAbortError());
        }
        input.signal?.addEventListener('abort', onAbort, { once: true });
        cohort.controller.signal.addEventListener('abort', onAbort, { once: true });
        if (input.signal?.aborted || cohort.controller.signal.aborted) {
            onAbort();
            return;
        }
        void cohort.granted.promise.then(() => finish());
        drainBankQueue(state);
    });
}

async function acquireAdmission(
    state: DecodedBankResourceState,
    key: string,
    baseKey: string,
    input: LoadDecodedBankInput
) {
    const cohort = createAdmissionCohort(state, key, baseKey);
    const consumer = addAdmissionConsumer(cohort, input);
    const { token } = consumer;
    try {
        await waitForAdmissionGrant(state, cohort, input);
        return {
            release: () => releaseAdmissionConsumer(state, consumer),
            reportActivity: () => {
                if (!consumer.released && !consumer.signal?.aborted) {
                    notifyAdmissionActivity(state, { admission: cohort, activeToken: token });
                }
            },
            setSharedShipmentGroup: (group: symbol | undefined) => {
                cohort.shipmentGroups.delete(token);
                if (
                    group &&
                    !consumer.released &&
                    !consumer.signal?.aborted &&
                    !cohort.controller.signal.aborted &&
                    state.admittedBank === cohort
                ) {
                    cohort.shipmentGroups.set(token, { group, signal: consumer.signal });
                }
            },
            reportSharedShipmentActivity: () => {
                if (!consumer.released && !consumer.signal?.aborted) {
                    notifyAdmissionActivity(state, {
                        admission: cohort,
                        activeToken: token,
                        shipmentGroup: cohort.shipmentGroups.get(token)?.group,
                    });
                }
            },
        };
    } catch (error) {
        releaseAdmissionConsumer(state, consumer);
        throw error;
    }
}

function reportAdmittedBankProgress(state: DecodedBankResourceState, entryKey: string): void {
    if (state.admittedBank?.key === entryKey) {
        notifyAdmissionActivity(state, { admission: state.admittedBank });
    }
}

function drainSampleQueue(state: DecodedBankResourceState): void {
    while (state.activeSampleLoads < state.maxConcurrentSampleLoads) {
        const task = state.sampleQueue[state.sampleQueueHead];
        if (!task) {
            return;
        }
        state.sampleQueueHead++;
        if (state.sampleQueueHead === state.sampleQueue.length) {
            state.sampleQueue.length = 0;
            state.sampleQueueHead = 0;
        }
        if (task.signal.aborted) {
            task.reject(createAbortError());
            continue;
        }

        state.activeSampleLoads++;
        state.sampleLoads++;
        let samplePromise: Promise<DecodedSample>;
        try {
            samplePromise = task.run();
        } catch (error) {
            state.activeSampleLoads--;
            state.sampleLoadFailures++;
            task.reject(error);
            continue;
        }
        void samplePromise
            .then(task.resolve, (error: unknown) => {
                state.sampleLoadFailures++;
                task.reject(error);
            })
            .finally(() => {
                state.activeSampleLoads--;
                drainSampleQueue(state);
            });
    }
}

function scheduleSampleLoad(
    state: DecodedBankResourceState,
    { signal, url }: { signal: AbortSignal; url: string }
): Promise<DecodedSample> {
    const loadSample = state.loadSample;
    return new Promise((resolve, reject) => {
        state.sampleQueue.push({
            run: () => loadSample(url, signal),
            resolve,
            reject,
            signal,
        });
        drainSampleQueue(state);
    });
}

function releaseDecodedBytes(state: DecodedBankResourceState, entry: BankEntry): void {
    state.decodedBytes -= entry.decodedBytes;
    entry.decodedBytes = 0;
}

function releaseRetiredEntry(state: DecodedBankResourceState, entry: BankEntry): void {
    if (!entry.retired || entry.activeLeases > 0) {
        return;
    }
    entry.samples.clear();
    releaseDecodedBytes(state, entry);
}

function removeEntry(
    state: DecodedBankResourceState,
    {
        entry,
        key,
        recordEviction = false,
        notifyConsumers = true,
    }: {
        entry: BankEntry;
        key: string;
        recordEviction?: boolean;
        notifyConsumers?: boolean;
    }
): void {
    const ownsCacheSlot = state.entries.get(key) === entry;
    if (ownsCacheSlot) {
        state.entries.delete(key);
    }
    if (ownsCacheSlot && state.currentBankKeys.get(entry.baseKey) === key) {
        state.currentBankKeys.delete(entry.baseKey);
    }
    if (notifyConsumers) {
        entry.consumerController.abort();
    }
    if (entry.state === 'loading') {
        entry.controller.abort();
        entry.samples.clear();
        releaseDecodedBytes(state, entry);
        return;
    }
    if (recordEviction) {
        state.evictions++;
    }
    entry.retired = true;
    releaseRetiredEntry(state, entry);
}

function makeRoomFor(state: DecodedBankResourceState, entry: BankEntry, additionalBytes: number): void {
    while (state.decodedBytes + additionalBytes > state.maxDecodedBytes) {
        let evictionCandidate: { key: string; entry: BankEntry } | null = null;
        for (const [key, candidate] of state.entries) {
            if (
                candidate === entry ||
                candidate.activeLeases > 0 ||
                candidate.consumers.size > 0 ||
                candidate.decodedBytes === 0 ||
                candidate.lastAccess >= entry.lastAccess
            ) {
                continue;
            }
            if (!evictionCandidate || candidate.lastAccess < evictionCandidate.entry.lastAccess) {
                evictionCandidate = { key, entry: candidate };
            }
        }
        if (!evictionCandidate) {
            throw new RangeError('Levain decoded-bank memory budget exceeded');
        }
        removeEntry(state, {
            entry: evictionCandidate.entry,
            key: evictionCandidate.key,
            recordEviction: true,
        });
    }
}

function reserveDecodedSample(state: DecodedBankResourceState, entry: BankEntry, sample: DecodedSample): void {
    const sampleBytes = sample.data.byteLength;
    makeRoomFor(state, entry, sampleBytes);
    entry.decodedBytes += sampleBytes;
    state.decodedBytes += sampleBytes;
}

function invalidateAdmissionsForBase(state: DecodedBankResourceState, baseKey: string): void {
    for (const admission of [state.admittedBank, ...state.bankQueue]) {
        if (admission?.baseKey === baseKey) {
            admission.controller.abort();
        }
    }
}

function removeCurrentBankForBase(state: DecodedBankResourceState, baseKey: string): void {
    const key = state.currentBankKeys.get(baseKey);
    if (!key) {
        return;
    }
    const entry = state.entries.get(key);
    if (!entry) {
        state.currentBankKeys.delete(baseKey);
        return;
    }
    removeEntry(state, { entry, key });
}

function beginClear(state: DecodedBankResourceState): void {
    state.clearing = true;
    state.clearEpoch++;
    for (const admission of [state.admittedBank, ...state.bankQueue]) {
        admission?.controller.abort();
    }
    state.bankQueue.length = 0;
}

function removeAllEntries(state: DecodedBankResourceState): void {
    for (const [key, entry] of state.entries) {
        removeEntry(state, { entry, key });
    }
}

function clearAdmissionLookups(state: DecodedBankResourceState): void {
    state.entries.clear();
    state.currentBankKeys.clear();
}

function finishClear(state: DecodedBankResourceState): void {
    state.clearing = false;
    drainBankQueue(state);
}

/**
 * Owns the bank and sample admission queues, the decoded-byte budget, and the
 * entry capacity/eviction/idle rules those queues enforce.
 */
export function createDecodedBankAdmission(state: DecodedBankResourceState) {
    return {
        acquireAdmission: (key: string, baseKey: string, input: LoadDecodedBankInput) =>
            acquireAdmission(state, key, baseKey, input),
        drainBankQueue: () => drainBankQueue(state),
        reportAdmittedBankProgress: (entryKey: string) => reportAdmittedBankProgress(state, entryKey),
        scheduleSampleLoad: (request: { signal: AbortSignal; url: string }) => scheduleSampleLoad(state, request),
        releaseRetiredEntry: (entry: BankEntry) => releaseRetiredEntry(state, entry),
        removeEntry: (removal: {
            entry: BankEntry;
            key: string;
            recordEviction?: boolean;
            notifyConsumers?: boolean;
        }) => removeEntry(state, removal),
        reserveDecodedSample: (entry: BankEntry, sample: DecodedSample) => reserveDecodedSample(state, entry, sample),
        invalidateAdmissionsForBase: (baseKey: string) => invalidateAdmissionsForBase(state, baseKey),
        removeCurrentBankForBase: (baseKey: string) => removeCurrentBankForBase(state, baseKey),
        beginClear: () => beginClear(state),
        removeAllEntries: () => removeAllEntries(state),
        clearAdmissionLookups: () => clearAdmissionLookups(state),
        finishClear: () => finishClear(state),
    };
}
