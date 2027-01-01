import { getLevainPortCloseSignal } from '#/infra/audioWorklet/levainPortLifetime';
import { raceAbortSignal } from '#/infra/audioWorklet/raceAbortSignal';

import { decodedBankResource } from './decodedBankResource';
import { type SampleLodConfig } from './helpers';
import { createChunkPacer, type ChunkPacer } from './sampleBankChunkBudget';
import { createSampleBankHandshake, type SampleBankHandshake, type UploadDecision } from './sampleBankHandshake';
import { portLoadsOf } from './sampleBankPortLifecycle';
import { sampleBankUploads } from './sampleBankUploads';

import type { LevainBankSummary } from '../../models/LevainBankSummary';
import type { LevainZoneSpan, LevainZoneTableBuilder } from '../../models/LevainZoneTables';
import type { DecodedBank, DecodedBankLease } from './createDecodedBankResource';

export type { ManifestArticulation, ManifestZone, SampleManifest } from './sampleManifest';

export const DEFAULT_LOD: SampleLodConfig = {
    maxMics: 0,
    maxRoundRobins: 0,
};

let bankLoadSequence = 0;

type SharedShipment = { bankKey: string; group: symbol };
// Tokens never repeat across ports or live/offline realms. A processor names
// its actual owner; matching the decoded publication then authenticates the PCM.
const sharedShipments = new Map<number, SharedShipment>();

function allocateBankLoadToken(): number {
    if (bankLoadSequence >= Number.MAX_SAFE_INTEGER) {
        throw new Error('Levain sample-bank load token capacity exhausted');
    }
    bankLoadSequence += 1;
    return bankLoadSequence;
}

export type LoadInstrumentFromManifestInput = {
    manifestUrl: string;
    basePath: string;
    expectedInstrumentId: string;
    nodePort: MessagePort;
    /** Computes the bank's zone tables off the render thread; never builds them on the render thread. */
    buildZoneTables: LevainZoneTableBuilder;
    velocityFallback?: boolean;
    lod?: SampleLodConfig;
    onProgress?: (progress: number | { type: 'activity' }) => void;
    /** Told which recordings this load keeps as soon as the manifest is read. */
    onBankSummary?: (summary: LevainBankSummary) => void;
    signal?: AbortSignal;
};

// ---------------------------------------------------------------------------
// Manifest loader
// ---------------------------------------------------------------------------

async function acquireBankForPort(
    input: Parameters<typeof decodedBankResource.acquire>[0],
    portClosed: AbortSignal
): Promise<DecodedBankLease | undefined> {
    let combined = portClosed;
    if (input.signal) {
        combined = AbortSignal.any([input.signal, portClosed]);
    }
    let lease: DecodedBankLease;
    try {
        lease = await decodedBankResource.acquire({ ...input, signal: combined });
    } catch (error) {
        if (input.signal?.aborted) {
            return undefined;
        }
        portClosed.throwIfAborted();
        throw error;
    }
    if (input.signal?.aborted) {
        lease.release();
        return undefined;
    }
    if (portClosed.aborted) {
        lease.release();
        portClosed.throwIfAborted();
    }
    return lease;
}

type StartedBankLoad = {
    loadToken: number;
    handshake: SampleBankHandshake;
    pacer: ChunkPacer;
    shipment: SharedShipment;
};

class ManifestBankLoad {
    private readonly input: LoadInstrumentFromManifestInput;
    private readonly lease: DecodedBankLease;
    private readonly bank: DecodedBank;
    private readonly portClosed: AbortSignal;
    private readonly loads: ReturnType<typeof portLoadsOf>;
    private readonly previous: Promise<void>;
    private readonly over = Promise.withResolvers<void>();

    // Set once `beginSampleBank` is posted: from then on the worklet holds a
    // bank for this token that someone must free, whether the load commits or not.
    private postedLoadToken: number | null = null;
    private releaseStarted = false;
    private handshake: SampleBankHandshake | null = null;
    private completed = false;
    // Paces the chunk uploads of this load; made with its handshake.
    private pacer: ChunkPacer | null = null;
    private shipment: SharedShipment | undefined;
    private registeredLoadToken: number | undefined;
    private ownerLoadToken: number | undefined;
    private uploadsPcm = false;
    private commitPosted = false;

    constructor(input: LoadInstrumentFromManifestInput, lease: DecodedBankLease, portClosed: AbortSignal) {
        this.input = input;
        this.lease = lease;
        this.bank = lease.bank;
        this.portClosed = portClosed;
        // Register with the port before anything is posted, so a load that starts
        // while this one may still commit waits for it (see `PortLoads`).
        this.loads = portLoadsOf(input.nodePort);
        this.previous = this.loads.tail;
        this.loads.tail = this.over.promise;
    }

    async load(): Promise<DecodedBank | undefined> {
        try {
            return await this.run();
        } finally {
            this.finish();
        }
    }

    private async run(): Promise<DecodedBank | undefined> {
        if (!(await this.awaitTurn())) {
            return undefined;
        }
        const started = this.start();
        const decision = await started.handshake.uploadRequired;
        this.applyUploadDecision(decision, started);
        const sampleIdMap = await this.uploadSamples(started, decision.uploadRequired);
        const zoneSpans = await sampleBankUploads.uploadZoneDescriptors({
            bank: this.bank,
            sampleIdMap,
            nodePort: this.input.nodePort,
            loadToken: started.loadToken,
            pacer: started.pacer,
            signal: this.input.signal,
        });
        this.postLegatoTransitions(started, sampleIdMap);
        await this.buildAndUploadZoneTables(started, zoneSpans);
        await this.commitAndAwait(started);
        return this.bank;
    }

    /**
     * Hold this load's `beginSampleBank` until every earlier load on the port is
     * over, the bank the last one displaced fully freed a bounded step at a
     * time; begin would otherwise free what is left in one call on the render
     * thread. An abort ends the wait (the promise itself never rejects).
     */
    private async awaitTurn(): Promise<boolean> {
        const signal = this.input.signal;
        await raceAbortSignal(this.previous, signal).catch((error: unknown) => {
            if (!signal?.aborted) {
                throw error;
            }
        });
        if (signal?.aborted) {
            return false;
        }
        this.portClosed.throwIfAborted();
        if (this.loads.processorEnded) {
            // The processor gives no bank answer from here on, so a begin
            // would never be answered.
            throw this.loads.processorEnded;
        }
        return true;
    }

    private start(): StartedBankLoad {
        const { nodePort, signal } = this.input;
        const loadToken = allocateBankLoadToken();
        const handshake = createSampleBankHandshake(nodePort, loadToken, signal);
        this.handshake = handshake;
        // Made before the begin whatever the role: a load that uploads no PCM
        // still stages its zone tables, and must hear the processor end or
        // the worklet refuse the load while they are being built.
        const shipment: SharedShipment = { bankKey: this.bank.bankKey, group: Symbol('Levain PCM shipment') };
        sharedShipments.set(loadToken, shipment);
        this.shipment = shipment;
        this.registeredLoadToken = loadToken;
        const pacer = createChunkPacer({
            nodePort,
            loadToken,
            signal,
            onSampleActivity: this.lease.reportSharedShipmentActivity,
            onDescriptorActivity: () => {
                this.lease.reportActivity();
                this.joinOwnerShipment();
            },
            onZoneActivity: () => {
                if (this.uploadsPcm && sharedShipments.get(loadToken) === shipment) {
                    this.lease.reportSharedShipmentActivity();
                } else {
                    this.lease.reportActivity();
                }
                this.joinOwnerShipment();
            },
        });
        this.pacer = pacer;
        nodePort.postMessage({
            type: 'beginSampleBank',
            bankKey: this.bank.bankKey,
            instrumentId: this.bank.instrumentId,
            loadToken,
        });
        this.postedLoadToken = loadToken;
        return { loadToken, handshake, pacer, shipment };
    }

    private joinOwnerShipment(): void {
        if (
            !this.commitPosted ||
            this.ownerLoadToken === undefined ||
            this.pacer?.hasOutstandingZoneChunks() ||
            this.input.signal?.aborted
        ) {
            return;
        }
        const owner = sharedShipments.get(this.ownerLoadToken);
        if (owner?.bankKey === this.bank.bankKey) {
            this.lease.setSharedShipmentGroup(owner.group);
        }
    }

    private applyUploadDecision(decision: UploadDecision, started: StartedBankLoad): void {
        this.ownerLoadToken = decision.ownerLoadToken;
        this.input.signal?.throwIfAborted();
        if (decision.uploadRequired) {
            this.uploadsPcm = true;
            this.lease.setSharedShipmentGroup(started.shipment.group);
        }
        this.lease.reportActivity();
    }

    private async uploadSamples(started: StartedBankLoad, uploadRequired: boolean): Promise<Map<string, number>> {
        const { nodePort, signal } = this.input;
        const sampleIdMap = new Map<string, number>();
        for (const [sampleId, file] of this.bank.files.entries()) {
            signal?.throwIfAborted();
            const decoded = this.bank.samples.get(file);
            if (!decoded) {
                throw new Error(
                    `Decoded Levain bank ${this.bank.instrumentId}@${this.bank.version} is missing ${file}`
                );
            }
            sampleIdMap.set(file, sampleId);
            if (uploadRequired) {
                await sampleBankUploads.uploadSampleInChunks({
                    nodePort,
                    loadToken: started.loadToken,
                    sampleId,
                    decoded,
                    pacer: started.pacer,
                });
            }
        }
        return sampleIdMap;
    }

    private postLegatoTransitions(started: StartedBankLoad, sampleIdMap: ReadonlyMap<string, number>): void {
        const { nodePort, signal } = this.input;
        // Recorded interval samples. The engine prefers one of these over its
        // crossfade fallback for any slur whose (interval, dynamic, transition
        // type) it can match.
        //
        // Grouped with the other staging messages for readability, not because
        // the position matters: `LevainEngine::add_legato_transition` adds to
        // the pending bank's transition store the same way `add_zone` adds to
        // its zone map, and `commit_sample_bank` swaps that store in, so a
        // message landing either side of the zone tables still takes.
        // `loadToken` is what makes a transition from an abandoned load stale.
        for (const transition of this.bank.legatoTransitions) {
            signal?.throwIfAborted();
            const sampleId = sampleIdMap.get(transition.file);
            if (sampleId === undefined) {
                throw new Error(
                    `Decoded Levain bank ${this.bank.instrumentId}@${this.bank.version} has no id for ${transition.file}`
                );
            }
            const message = {
                type: 'addLegatoTransition',
                loadToken: started.loadToken,
                sampleId,
                interval: transition.interval,
                transitionType: transition.transitionType,
                dynamic: transition.dynamic,
                crossfadeOutMs: transition.crossfadeOutMs,
            };
            if (transition.micId === undefined) {
                nodePort.postMessage(message);
            } else {
                nodePort.postMessage({ ...message, micId: transition.micId });
            }
        }
    }

    private async buildAndUploadZoneTables(started: StartedBankLoad, zoneSpans: LevainZoneSpan[]): Promise<void> {
        const { nodePort, signal } = this.input;
        const dimensions = { numArticulations: this.bank.numArticulations, numMics: this.bank.numMics };
        // The build stops at once on an abort, on this load's refusal or on the
        // processor ending, and nothing is staged once any of them has come.
        const building = signal ? AbortSignal.any([signal, started.pacer.stopped]) : started.pacer.stopped;
        const request = sampleBankUploads.createZoneTableRequest(zoneSpans, dimensions, this.input.velocityFallback);
        const tables = await raceAbortSignal(this.input.buildZoneTables(request, building), building);
        building.throwIfAborted();
        await sampleBankUploads.uploadZoneTables({
            nodePort,
            loadToken: started.loadToken,
            dimensions,
            tables,
            pacer: started.pacer,
        });
    }

    private async commitAndAwait(started: StartedBankLoad): Promise<void> {
        this.input.nodePort.postMessage({ type: 'commitSampleBank', loadToken: started.loadToken });
        // From here the worklet may commit before it ever sees a later abort
        // (see `onAbort`'s use of this flag) — tell the handshake so a
        // superseding abort waits for the worklet's own terminal message
        // instead of rejecting a load the engine goes on to commit.
        started.handshake.markCommitPosted();
        this.commitPosted = true;
        this.joinOwnerShipment();
        await started.handshake.completed;
        this.lease.reportActivity();
        this.completed = true;
        this.releaseStarted = true;
        started.pacer.allowRetirement();
        this.loads.releaseRetiredBank(started.loadToken, { onOver: this.over.resolve });
    }

    private finish(): void {
        this.lease.setSharedShipmentGroup(undefined);
        if (this.registeredLoadToken !== undefined && sharedShipments.get(this.registeredLoadToken) === this.shipment) {
            sharedShipments.delete(this.registeredLoadToken);
        }
        // A failed abort post leaves the bank fenced until the processor ends.
        let canRequestRetirement = true;
        if (this.handshake && !this.completed) {
            canRequestRetirement = this.handshake.cancel();
        }
        if (canRequestRetirement) {
            this.pacer?.allowRetirement();
        }
        this.pacer?.dispose();
        if (!this.releaseStarted) {
            if (this.postedLoadToken === null) {
                // It never posted a begin: it is over once the loads before it are.
                this.over.resolve(this.previous);
            } else {
                // The worklet retired the bank this load staged when it aborted
                // it, or committed it before the abort arrived. Either way the
                // load is over only once that bank is freed, and the port
                // delivers this request after the abort.
                this.loads.releaseRetiredBank(this.postedLoadToken, {
                    onOver: this.over.resolve,
                    canRequest: canRequestRetirement,
                });
            }
        }
        this.lease.release();
    }
}

/**
 * Load a complete instrument from a manifest file.
 * Negotiates shared-bank ownership, uploads PCM only for the elected owner,
 * stages the zone tables `buildZoneTables` computed (every role stages its own),
 * and resolves only after the worklet commits the bank.
 *
 * @param manifestUrl URL to the JSON manifest
 * @param basePath Base path for sample file URLs
 * @param nodePort The worklet node's MessagePort
 * @param lod LOD configuration for memory management
 * @param onProgress Optional progress callback (0-1)
 * @param signal Optional abort signal. When a newer load supersedes this one,
 *   the caller aborts it; per-load tokens fence any messages already queued for
 *   the superseded transaction from the replacement bank.
 * @returns The decoded bank the worklet committed, or undefined when the
 *   caller's own pre-flight checks abort this load before it ever asks the
 *   worklet to negotiate a bank (a superseded load resolves rather than
 *   throwing; see the `signal` fencing above). Once `commitSampleBank` has been
 *   posted, an abort no longer settles this promise locally — the worklet may
 *   already be delivering its commit — so only the worklet's own terminal
 *   answer settles it from there: `sampleBankLoaded` resolves with the bank
 *   (even though aborted), and `sampleBankError`, `error`, or `disposed`
 *   rejects with the abort's reason or the worklet's own failure.
 */
export async function loadInstrumentFromManifest({
    manifestUrl,
    basePath,
    expectedInstrumentId,
    nodePort,
    buildZoneTables,
    velocityFallback,
    lod = DEFAULT_LOD,
    onProgress,
    onBankSummary,
    signal,
}: LoadInstrumentFromManifestInput): Promise<DecodedBank | undefined> {
    const portClosed = getLevainPortCloseSignal(nodePort);
    portClosed.throwIfAborted();
    const acquiredLease = await acquireBankForPort(
        { manifestUrl, basePath, expectedInstrumentId, lod, onProgress, onBankSummary, signal },
        portClosed
    );
    if (!acquiredLease) {
        return undefined;
    }
    return new ManifestBankLoad(
        {
            manifestUrl,
            basePath,
            expectedInstrumentId,
            nodePort,
            buildZoneTables,
            velocityFallback,
            lod,
            onProgress,
            signal,
        },
        acquiredLease,
        portClosed
    ).load();
}
