import { logger } from '#/infra/logger/appLogger';

import {
    decodedBankResourceSupport,
    type BankEntry,
    type DecodedBank,
    type DecodedBankLease,
    type DecodedBankProgress,
    type DecodedBankResourceDiagnostics,
    type DecodedBankResourceState,
    type DecodedBankZone,
    type LoadDecodedBankInput,
} from './decodedBankResourceState';

import type { MicPositionType } from '../../models/LevainPatch';
import type { createDecodedBankAdmission } from './decodedBankAdmission';
import type { ManifestLegatoTransition, SampleManifest } from './sampleManifest';

const { allocateBankPublicationKey, createAbortError, throwIfAborted, normalizeError, encodePath } =
    decodedBankResourceSupport;

type DecodedBankAdmission = ReturnType<typeof createDecodedBankAdmission>;

type DecodedBankZonePlan = {
    zones: DecodedBankZone[];
    numArticulations: number;
    numMics: number;
    micPositions: (MicPositionType | null)[];
    /** Positions that retain at least one playable note-on zone. */
    playableMicIds: ReadonlySet<number>;
};

function notifyListener(
    entry: BankEntry,
    token: symbol,
    listener: (progress: DecodedBankProgress) => void,
    progress: DecodedBankProgress
): void {
    try {
        listener(progress);
    } catch (error) {
        entry.listeners.delete(token);
        logger.warn('Levain decoded-bank progress listener failed:', error);
    }
}

function notifyProgress(admission: DecodedBankAdmission, entry: BankEntry, progress: number): void {
    if (progress > entry.progress) {
        admission.reportAdmittedBankProgress(entry.key);
    }
    entry.progress = progress;
    for (const [token, listener] of entry.listeners) {
        notifyListener(entry, token, listener, progress);
    }
}

function planDecodedBankZones(manifest: SampleManifest, lod: LoadDecodedBankInput['lod']): DecodedBankZonePlan {
    const zones: DecodedBankZone[] = [];
    let numArticulations = 0;
    let numMics = manifest.micPositions.length;
    for (const articulation of manifest.articulations) {
        numArticulations = Math.max(numArticulations, articulation.id + 1);
        for (const zone of articulation.zones) {
            if (lod.maxMics > 0 && zone.micId >= lod.maxMics) {
                continue;
            }
            if (lod.maxRoundRobins > 0 && zone.rrPos >= lod.maxRoundRobins) {
                continue;
            }
            zones.push(Object.freeze({ zone, articulationId: articulation.id }));
        }
    }
    if (lod.maxMics > 0) {
        numMics = Math.min(numMics, lod.maxMics);
    }
    if (zones.length === 0) {
        throw new TypeError(`Levain manifest ${manifest.instrumentId}@${manifest.version} has no playable zones`);
    }
    const playableMicIds = new Set(zones.filter(({ zone }) => !zone.isRelease).map(({ zone }) => zone.micId));
    const micPositions = manifest.micPositions
        .slice(0, numMics)
        .map((position, index) => (playableMicIds.has(index) ? position : null));
    return { zones, numArticulations, numMics, micPositions, playableMicIds };
}

/**
 * The transitions this load can actually play. A recording tagged for a
 * microphone the load excluded (LOD or no retained note-on zone) is neither
 * decoded nor shipped; a shared recording stays available to every loaded
 * position, and a position without any transition keeps its sustain.
 */
function selectDecodedBankTransitions(
    manifest: SampleManifest,
    plan: DecodedBankZonePlan
): readonly ManifestLegatoTransition[] {
    return Object.freeze(
        manifest.legatoTransitions.filter(
            (transition) => transition.micId === undefined || plan.playableMicIds.has(transition.micId)
        )
    );
}

function collectDecodedBankFiles(
    zones: readonly DecodedBankZone[],
    transitions: readonly ManifestLegatoTransition[]
): string[] {
    const files: string[] = [];
    const seenFiles = new Set<string>();
    for (const { zone } of zones) {
        if (!seenFiles.has(zone.file)) {
            seenFiles.add(zone.file);
            files.push(zone.file);
        }
    }
    for (const transition of transitions) {
        if (!seenFiles.has(transition.file)) {
            seenFiles.add(transition.file);
            files.push(transition.file);
        }
    }
    return files;
}

async function decodeBank(
    state: DecodedBankResourceState,
    admission: DecodedBankAdmission,
    {
        controller,
        entry,
        input,
        manifest,
    }: {
        controller: AbortController;
        entry: BankEntry;
        input: LoadDecodedBankInput;
        manifest: SampleManifest;
    }
): Promise<DecodedBank> {
    if (controller.signal.aborted) {
        throw createAbortError();
    }

    const plan = planDecodedBankZones(manifest, input.lod);
    const { zones, numArticulations, numMics, micPositions } = plan;
    const legatoTransitions = selectDecodedBankTransitions(manifest, plan);
    const files = collectDecodedBankFiles(zones, legatoTransitions);
    const samples = entry.samples;
    if (files.length === 0) {
        notifyProgress(admission, entry, 1);
    } else {
        let completed = 0;
        let nextFileIndex = 0;

        async function decodeNextFile(): Promise<void> {
            while (nextFileIndex < files.length) {
                if (controller.signal.aborted) {
                    throw createAbortError();
                }
                const file = files[nextFileIndex];
                nextFileIndex++;
                if (!file) {
                    return;
                }
                const url = `${input.basePath}/${encodePath(file)}`;
                const sample = await admission.scheduleSampleLoad({ signal: controller.signal, url });
                throwIfAborted(controller.signal);
                admission.reserveDecodedSample(entry, sample);
                samples.set(file, sample);
                completed++;
                notifyProgress(admission, entry, completed / files.length);
            }
        }

        const workerCount = Math.min(files.length, state.maxConcurrentSampleLoads);
        const workers = Array.from({ length: workerCount }, () => decodeNextFile());
        try {
            await Promise.all(workers);
        } catch (error) {
            controller.abort();
            samples.clear();
            throw error;
        }
    }

    return Object.freeze({
        bankKey: entry.publicationKey,
        version: manifest.version,
        instrumentId: manifest.instrumentId,
        files: Object.freeze(files),
        samples,
        zones: Object.freeze(zones),
        legatoTransitions,
        numArticulations,
        numMics,
        micPositions: Object.freeze(micPositions),
        decodedByteLength: entry.decodedBytes,
    });
}

type CacheEntryRequest = {
    key: string;
    baseKey: string;
    input: LoadDecodedBankInput;
    manifest: SampleManifest;
};

function createEntry(
    state: DecodedBankResourceState,
    admission: DecodedBankAdmission,
    { key, baseKey, input, manifest }: CacheEntryRequest
): BankEntry {
    const controller = new AbortController();
    const entry: BankEntry = {
        key,
        publicationKey: allocateBankPublicationKey(key),
        baseKey,
        consumerController: new AbortController(),
        controller,
        consumers: new Set(),
        activeLeases: 0,
        decodedBytes: 0,
        lastAccess: ++state.accessSequence,
        listeners: new Map(),
        progress: 0,
        promise: null,
        samples: new Map(),
        retired: false,
        state: 'loading',
    };
    entry.promise = decodeBank(state, admission, { controller, entry, input, manifest }).then(
        (bank) => {
            if (controller.signal.aborted) {
                throw createAbortError();
            }
            entry.state = 'resolved';
            return bank;
        },
        (error: unknown) => {
            if (!(error instanceof DOMException && error.name === 'AbortError')) {
                state.failedBanks++;
            }
            admission.removeEntry({ entry, key, notifyConsumers: false });
            throw error;
        }
    );
    return entry;
}

function selectCacheEntry(
    state: DecodedBankResourceState,
    admission: DecodedBankAdmission,
    { key, baseKey, input, manifest }: CacheEntryRequest
): BankEntry {
    const previousKey = state.currentBankKeys.get(baseKey);
    if (previousKey && previousKey !== key) {
        const previousEntry = state.entries.get(previousKey);
        if (previousEntry) {
            admission.removeEntry({ entry: previousEntry, key: previousKey });
        } else {
            state.currentBankKeys.delete(baseKey);
        }
    }

    let entry = state.entries.get(key);
    if (entry) {
        state.cacheHits++;
        entry.lastAccess = ++state.accessSequence;
    } else {
        state.cacheMisses++;
        entry = createEntry(state, admission, { key, baseKey, input, manifest });
        state.entries.set(key, entry);
    }
    state.currentBankKeys.set(baseKey, key);
    return entry;
}

type CacheEntryConsumption = {
    key: string;
    entry: BankEntry;
    input: LoadDecodedBankInput;
};

function createConsumerLease(
    state: DecodedBankResourceState,
    admission: DecodedBankAdmission,
    entry: BankEntry,
    bank: DecodedBank
): DecodedBankLease {
    entry.activeLeases++;
    state.activeLeases++;
    let released = false;
    return Object.freeze({
        bank,
        reportActivity: () => {},
        setSharedShipmentGroup: () => {},
        reportSharedShipmentActivity: () => {},
        release(): void {
            if (released) {
                return;
            }
            released = true;
            entry.activeLeases--;
            state.activeLeases--;
            admission.releaseRetiredEntry(entry);
        },
    });
}

function consumeEntry(
    state: DecodedBankResourceState,
    admission: DecodedBankAdmission,
    { key, entry, input }: CacheEntryConsumption
): Promise<DecodedBankLease> {
    const sharedPromise = entry.promise;
    if (!sharedPromise) {
        throw new Error('Levain decoded-bank entry was consumed before initialization');
    }

    const token = Symbol('Levain decoded-bank consumer');
    entry.consumers.add(token);
    const listener = input.onProgress;
    const signal = input.signal;
    return new Promise((resolve, reject) => {
        let settled = false;

        function releaseConsumer(): void {
            if (signal) {
                signal.removeEventListener('abort', onAbort);
            }
            entry.consumerController.signal.removeEventListener('abort', onAbort);
            entry.listeners.delete(token);
            entry.consumers.delete(token);
            if (entry.state === 'loading' && entry.consumers.size === 0 && state.entries.get(key) === entry) {
                admission.removeEntry({ entry, key });
            }
        }

        function onAbort(): void {
            if (settled) {
                return;
            }
            settled = true;
            releaseConsumer();
            reject(createAbortError());
        }

        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
        }
        entry.consumerController.signal.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted || entry.consumerController.signal.aborted) {
            onAbort();
        }
        if (!signal?.aborted && listener) {
            entry.listeners.set(token, listener);
            notifyListener(entry, token, listener, entry.progress);
        }
        void sharedPromise.then(
            (bank) => {
                if (!settled) {
                    settled = true;
                    releaseConsumer();
                    if (entry.retired || state.entries.get(key) !== entry) {
                        reject(createAbortError());
                    } else {
                        resolve(createConsumerLease(state, admission, entry, bank));
                    }
                }
                return undefined;
            },
            (error: unknown) => {
                if (!settled) {
                    settled = true;
                    releaseConsumer();
                    reject(normalizeError(error));
                }
                return undefined;
            }
        );
    });
}

function getDiagnostics(state: DecodedBankResourceState): DecodedBankResourceDiagnostics {
    let resolvedBanks = 0;
    let inFlightBanks = 0;
    for (const entry of state.entries.values()) {
        if (entry.state === 'resolved') {
            resolvedBanks++;
        } else {
            inFlightBanks++;
        }
    }
    return {
        cacheHits: state.cacheHits,
        cacheMisses: state.cacheMisses,
        manifestLoads: state.manifestLoads,
        sampleLoads: state.sampleLoads,
        sampleLoadFailures: state.sampleLoadFailures,
        failedBanks: state.failedBanks,
        evictions: state.evictions,
        resolvedBanks,
        inFlightBanks,
        decodedBytes: state.decodedBytes,
        activeLeases: state.activeLeases,
        activeSampleLoads: state.activeSampleLoads,
        queuedSampleLoads: state.sampleQueue.length - state.sampleQueueHead,
    };
}

/**
 * Owns decoded cache-entry creation and decode, lease-consumer acquisition,
 * progress listeners, and the diagnostics reading of the shared state.
 */
export function createDecodedBankLease(state: DecodedBankResourceState, admission: DecodedBankAdmission) {
    return {
        selectCacheEntry: (baseKey: string, key: string, input: LoadDecodedBankInput, manifest: SampleManifest) =>
            selectCacheEntry(state, admission, { baseKey, key, input, manifest }),
        consumeEntry: (key: string, entry: BankEntry, input: LoadDecodedBankInput) =>
            consumeEntry(state, admission, { key, entry, input }),
        getDiagnostics: () => getDiagnostics(state),
    };
}
