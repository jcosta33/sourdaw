import { logger } from '#/infra/logger/appLogger';

import { type AudioGraphCommand } from '../../models/AudioGraphBackend';
import { audioBufferCache } from '../../stores/audioBufferCache';

import { interleaveAudioBufferPcm } from './interleaveAudioBufferPcm';
import {
    type NativeGraphTransport,
    type NativeTimelineLifecycleRequest,
    type NativeTimelineMaterialDescriptor,
} from './nativeGraphTransport';

type CapturedMaterial = Readonly<{
    descriptor: NativeTimelineMaterialDescriptor;
    buffer: AudioBuffer;
    isCurrent: () => boolean;
}>;
type SourceSpan = Readonly<{ start: number; end: number }>;
type Material = Readonly<{
    parent: CapturedMaterial;
    descriptor: NativeTimelineMaterialDescriptor;
    span: SourceSpan;
}>;
type Placement = Readonly<{ parent: CapturedMaterial; span: SourceSpan; index: number }>;
type PlacementBinding = Readonly<{ materialVersion: string; sourceOffsetSeconds?: number }>;
type Claim = Readonly<{
    lease: string;
    placements: ReadonlyMap<number, PlacementBinding>;
    sources: ReadonlyMap<string, Material>;
    parents: ReadonlyMap<string, CapturedMaterial>;
    requireCurrent: ReadonlyMap<string, CapturedMaterial>;
    sampleIds: readonly string[];
}>;
type MaterialConsumer = Readonly<{
    capture(commands: readonly AudioGraphCommand[]): ReadonlyMap<string, CapturedMaterial>;
    assertOpen(): void;
    assertCurrent(claim: Claim): void;
    isClosed(): boolean;
    run<Result>(operation: () => Promise<Result>): Promise<Result>;
    prepare(
        commands: readonly AudioGraphCommand[],
        replace?: boolean,
        captured?: ReadonlyMap<string, CapturedMaterial>
    ): Promise<Claim>;
    accept(claim: Claim): Promise<void>;
    decline(claim: Claim): Promise<void>;
    context(): Readonly<{ lease: string }>;
    dispose(): void;
}>;
type ConsumerMode = 'whole' | 'live' | 'prime';
type Owner = {
    closed: boolean;
    primed?: Claim;
    native?: Promise<string>;
    transport?: NativeGraphTransport;
    pending: Set<Promise<unknown>>;
    consumers: Set<MaterialConsumer>;
    retirement?: Promise<void>;
};

// Only the real synchronous snapshot producer (and owned fixtures) can issue
// this witness. A bare mutable AudioBuffer is never an immutable-content claim.
const ownedSnapshots = new WeakMap<object, Readonly<{ sourceId: string; version: string; owner: Owner }>>();
// Fenced native prepare limits in timeline_sample_lifecycle.rs.
const MAX_MATERIALS = 8_192;
const MAX_MATERIAL_FRAMES = 48_000 * 600;
// The native mapper rounds both the source/device ratio and the composed rate
// to f32. Four f32 units of roundoff cover both roundings and the f64 math.
const RATE_ROUNDING_HEADROOM = 1 + 2 ** -22;
const RETIREMENT_TIMEOUT_MS = 10_000;
const RETIREMENT_POLL_MS = 20;

function newOwner(): Owner {
    return { closed: false, pending: new Set(), consumers: new Set() };
}

let currentOwner = newOwner();

function requireOpen(owner: Owner, closed = false): void {
    if (owner.closed || closed) {
        throw new Error('Native timeline material owner or consumer is closed');
    }
}

function record(value: unknown): Record<string, unknown> {
    if (typeof value !== 'object' || value === null) {
        throw new Error('Native timeline lifecycle returned a malformed receipt');
    }
    return value as Record<string, unknown>;
}

function token(value: unknown): string {
    if (typeof value !== 'string' || value.length === 0 || value.length > 256) {
        throw new Error('Native timeline lifecycle returned an invalid token');
    }
    return value;
}

async function control(
    transport: NativeGraphTransport,
    request: NativeTimelineLifecycleRequest
): Promise<Record<string, unknown>> {
    if (!transport.timelineSampleLifecycle) {
        throw new Error('Native host does not support timeline material leases; rebuild the native addon');
    }
    return record(await transport.timelineSampleLifecycle(request));
}

function open(owner: Owner, transport: NativeGraphTransport): Promise<string> {
    requireOpen(owner);
    if (!owner.native) {
        owner.transport = transport;
        owner.native = control(transport, { action: 'open' }).then((receipt) => token(receipt.owner));
    }
    return owner.native;
}

function track<Result>(owner: Owner, operation: Promise<Result>): Promise<Result> {
    owner.pending.add(operation);
    void operation.finally(() => owner.pending.delete(operation)).catch(() => undefined);
    return operation;
}

function materialKey(descriptor: NativeTimelineMaterialDescriptor): string {
    return JSON.stringify([descriptor.sourceId, descriptor.version]);
}

function ownSnapshot(
    sourceId: string,
    buffer: Pick<AudioBuffer, 'length' | 'sampleRate' | 'numberOfChannels' | 'getChannelData'>,
    original?: AudioBuffer
): void {
    const owner = currentOwner;
    requireOpen(owner);
    const publication = original ? audioBufferCache.readRuntimeMaterialPublication(sourceId, original) : undefined;
    const prior = ownedSnapshots.get(buffer);
    if (prior?.owner === owner && prior.sourceId === sourceId) {
        return;
    }
    ownedSnapshots.set(buffer, {
        sourceId,
        owner,
        version: publication === undefined ? `snapshot-${crypto.randomUUID()}` : `publication-${publication}`,
    });
}

function captureMaterial(sourceId: string, buffer: AudioBuffer, owner: Owner): CapturedMaterial {
    const publication = audioBufferCache.readRuntimeMaterialPublication(sourceId, buffer);
    const snapshot = ownedSnapshots.get(buffer);
    if (publication === undefined && (!snapshot || snapshot.owner !== owner || snapshot.sourceId !== sourceId)) {
        throw new Error(`Native clip source "${sourceId}" needs an authenticated publication or owned snapshot`);
    }
    if (buffer.numberOfChannels !== 1 && buffer.numberOfChannels !== 2) {
        throw new Error(`Native clip source "${sourceId}" must be mono or stereo`);
    }
    const version = publication === undefined ? snapshot?.version : `publication-${publication}`;
    if (!version) {
        throw new Error('Native timeline snapshot has no material version');
    }
    let isCurrent = (): boolean => !owner.closed;
    if (publication !== undefined) {
        isCurrent = () => audioBufferCache.readRuntimeMaterialPublication(sourceId, buffer) === publication;
    }
    return {
        buffer,
        descriptor: {
            sourceId,
            version,
            channels: buffer.numberOfChannels,
            frames: buffer.length,
            sampleRate: buffer.sampleRate,
        },
        isCurrent,
    };
}

function captureSources(
    commands: readonly AudioGraphCommand[],
    owner: Owner,
    closed = false
): ReadonlyMap<string, CapturedMaterial> {
    requireOpen(owner, closed);
    const captured = new Map<string, CapturedMaterial>();
    for (const command of commands) {
        if (command.kind !== 'schedule-clip' || !command.playback.source.buffer) {
            continue;
        }
        const { sourceId, buffer } = command.playback.source;
        const row = captureMaterial(sourceId, buffer, owner);
        const previous = captured.get(sourceId);
        if (previous && previous.descriptor.version !== row.descriptor.version) {
            throw new Error(`Native batch carries conflicting versions of "${sourceId}"`);
        }
        captured.set(sourceId, row);
    }
    return captured;
}

function assertCurrent(captured: ReadonlyMap<string, CapturedMaterial>): void {
    for (const [sourceId, row] of captured) {
        if (!row.isCurrent()) {
            throw new Error(`Native clip source "${sourceId}" publication changed before admission`);
        }
    }
}

function wholeSource(parent: CapturedMaterial): SourceSpan {
    return { start: 0, end: parent.descriptor.frames };
}

function sourceSpan(
    parent: CapturedMaterial,
    playback: Extract<AudioGraphCommand, { kind: 'schedule-clip' }>['playback']
): SourceSpan {
    const rate = Math.fround(parent.descriptor.sampleRate);
    const start = Math.round(playback.sourceOffsetSeconds * rate);
    if (
        !(playback.sourceOffsetSeconds >= 0) ||
        !Number.isSafeInteger(start) ||
        start >= parent.descriptor.frames ||
        !(playback.durationSeconds > 0) ||
        !(playback.playbackRate > 0)
    ) {
        // Keep the original native validation and past-EOF silence.
        return wholeSource(parent);
    }

    // An active device frame is below round(duration * deviceRate), so its
    // time is strictly below duration. Bound the parent read on the source
    // grid independent of the projector or actual device rate. Seam fragments
    // keep the parent offset and duration. Include the right interpolation
    // neighbour, then stop at real EOF so the renderer keeps its EOF hold.
    const travel = playback.durationSeconds * playback.playbackRate * rate;
    if (!Number.isFinite(travel)) {
        return wholeSource(parent);
    }
    return {
        start,
        end: Math.min(parent.descriptor.frames, Math.ceil(start + travel * RATE_ROUNDING_HEADROOM) + 1),
    };
}

function materialForSpan(parent: CapturedMaterial, span: SourceSpan): Material {
    const descriptor = parent.descriptor;
    if (span.start === 0 && span.end === descriptor.frames) {
        return { parent, descriptor, span };
    }
    return {
        parent,
        span,
        descriptor: {
            ...descriptor,
            version: `${descriptor.version}:frames:${String(span.start)}:${String(span.end)}`,
            frames: span.end - span.start,
        },
    };
}

function indexMaterials(materials: Iterable<Material>): ReadonlyMap<string, Material[]> {
    const bySource = new Map<string, Material[]>();
    for (const material of materials) {
        const id = material.descriptor.sourceId;
        const rows = bySource.get(id);
        if (rows) {
            rows.push(material);
        } else {
            bySource.set(id, [material]);
        }
    }
    return bySource;
}

function coveringMaterial(
    materials: readonly Material[],
    parent: CapturedMaterial,
    span: SourceSpan
): Material | undefined {
    let best: Material | undefined;
    for (const material of materials) {
        if (
            material.parent.descriptor.version === parent.descriptor.version &&
            material.span.start <= span.start &&
            material.span.end >= span.end &&
            (!best || material.descriptor.frames < best.descriptor.frames)
        ) {
            best = material;
        }
    }
    return best;
}

function placeMaterial(material: Material, placement: Placement, placements: Map<number, PlacementBinding>): void {
    placements.set(placement.index, {
        materialVersion: material.descriptor.version,
        ...(material.span.start === 0
            ? {}
            : {
                  sourceOffsetSeconds:
                      (placement.span.start - material.span.start) / Math.fround(material.descriptor.sampleRate),
              }),
    });
}

function planSourceMaterials(
    group: Placement[],
    accepted: readonly Material[],
    primed: readonly Material[],
    sources: Map<string, Material>,
    placements: Map<number, PlacementBinding>
): void {
    const unresolved: Placement[] = [];
    for (const placement of group) {
        const { parent, span } = placement;
        const resident = coveringMaterial(accepted, parent, span) ?? coveringMaterial(primed, parent, span);
        if (resident) {
            sources.set(materialKey(resident.descriptor), resident);
            placeMaterial(resident, placement, placements);
        } else {
            if (!parent.isCurrent()) {
                throw new Error(
                    `Native clip source "${parent.descriptor.sourceId}" publication changed outside its accepted material`
                );
            }
            unresolved.push(placement);
        }
    }

    // Merge overlapping new requirements. Repeated and split placements share
    // one immutable allocation, while gaps between trims are never uploaded.
    unresolved.sort((a, b) => a.span.start - b.span.start || b.span.end - a.span.end);
    let first = 0;
    while (first < unresolved.length) {
        const { parent, span } = unresolved[first]!;
        let end = span.end;
        let next = first + 1;
        while (next < unresolved.length) {
            const candidate = unresolved[next]!.span;
            const joinedEnd = Math.max(end, candidate.end);
            if (candidate.start >= end || joinedEnd - span.start > MAX_MATERIAL_FRAMES) {
                break;
            }
            end = joinedEnd;
            next++;
        }
        const row = materialForSpan(parent, { start: span.start, end });
        sources.set(materialKey(row.descriptor), row);
        for (let index = first; index < next; index++) {
            placeMaterial(row, unresolved[index]!, placements);
        }
        first = next;
    }
}

function fitMaterialCount(
    sources: Map<string, Material>,
    groups: ReadonlyMap<string, readonly Placement[]>,
    placements: Map<number, PlacementBinding>
): void {
    const eligible = [...indexMaterials(sources.values()).values()].filter((rows) => {
        const frames = rows[0]!.parent.descriptor.frames;
        return rows.length > 1 && Number.isSafeInteger(frames) && frames > 0 && frames <= MAX_MATERIAL_FRAMES;
    });
    // Collapse the fewest parent sources. For equal savings, widen the
    // smaller whole PCM allocation first.
    eligible.sort((a, b) => {
        const parentA = a[0]!.parent.descriptor;
        const parentB = b[0]!.parent.descriptor;
        return b.length - a.length || parentA.frames * parentA.channels - parentB.frames * parentB.channels;
    });

    let excess = sources.size - MAX_MATERIALS;
    let count = 0;
    while (excess > 0) {
        const rows = eligible[count];
        if (!rows) {
            return;
        }
        excess -= rows.length - 1;
        count++;
    }
    for (const rows of eligible.slice(0, count)) {
        const { parent } = rows[0]!;
        const whole = materialForSpan(parent, wholeSource(parent));
        for (const row of rows) {
            sources.delete(materialKey(row.descriptor));
        }
        sources.set(materialKey(whole.descriptor), whole);
        for (const placement of groups.get(whole.descriptor.sourceId) ?? []) {
            placeMaterial(whole, placement, placements);
        }
    }
}

function prepareSources(
    commands: readonly AudioGraphCommand[],
    replace: boolean,
    accepted: Claim | undefined,
    captured: ReadonlyMap<string, CapturedMaterial>,
    mode: ConsumerMode,
    primed: Claim | undefined
) {
    const sources = new Map<string, Material>(replace ? undefined : accepted?.sources);
    const parents = new Map<string, CapturedMaterial>(replace ? undefined : accepted?.parents);
    const groups = new Map<string, Placement[]>();
    const placements = new Map<number, PlacementBinding>();
    for (const [index, command] of commands.entries()) {
        if (command.kind !== 'schedule-clip') {
            continue;
        }
        const { sourceId, buffer } = command.playback.source;
        const parent = buffer ? captured.get(sourceId) : parents.get(sourceId);
        if (!parent) {
            throw new Error(`Native clip source "${sourceId}" needs its exact decoded material`);
        }
        const group = groups.get(sourceId);
        if (group && group[0]?.parent.descriptor.version !== parent.descriptor.version) {
            throw new Error(`Native batch carries conflicting versions of "${sourceId}"`);
        }
        if (buffer && !parent.isCurrent()) {
            throw new Error(`Native clip source "${sourceId}" publication changed before preparation`);
        }
        parents.set(sourceId, parent);
        const span = mode === 'whole' ? wholeSource(parent) : sourceSpan(parent, command.playback);
        if (group) {
            group.push({ parent, span, index });
        } else {
            groups.set(sourceId, [{ parent, span, index }]);
        }
    }
    const known = indexMaterials(replace ? [] : (accepted?.sources.values() ?? []));
    const primedBySource = indexMaterials(mode === 'live' ? (primed?.sources.values() ?? []) : []);
    for (const [sourceId, group] of groups) {
        const prior = known.get(sourceId) ?? [];
        // A bare placement can replay its own consumer's pinned history. A
        // retired publication does not gain new authority from a sibling prime.
        const primedRows = group[0]!.parent.isCurrent() ? (primedBySource.get(sourceId) ?? []) : [];
        planSourceMaterials(group, prior, primedRows, sources, placements);
    }

    // A fresh topology can fall back to a whole source at descriptor
    // pressure. Additive updates leave their accepted history pinned.
    if (mode !== 'whole' && (replace || !accepted) && sources.size > MAX_MATERIALS) {
        fitMaterialCount(sources, groups, placements);
    }

    const requireCurrent = new Map(captured);
    for (const [key, row] of sources) {
        const { sourceId } = row.descriptor;
        // A bare placement may ask for a new interval of the accepted
        // parent. Fence it too, even if a prime supplied all of its bytes.
        if (!accepted?.sources.has(key) && !requireCurrent.has(sourceId)) {
            requireCurrent.set(sourceId, row.parent);
        }
    }
    return { sources, parents, placements, requireCurrent };
}

function readMissingMaterial(value: unknown, sources: ReadonlyMap<string, Material>, seen: Set<string>) {
    const row = record(value);
    const sourceId = token(row.sourceId);
    const version = token(row.version);
    const key = JSON.stringify([sourceId, version]);
    const source = sources.get(key);
    if (
        !source ||
        seen.has(key) ||
        row.frames !== source.descriptor.frames ||
        row.channels !== source.descriptor.channels ||
        row.sampleRate !== source.descriptor.sampleRate
    ) {
        throw new Error('Native timeline lease returned material outside the captured request');
    }
    seen.add(key);
    return { sourceId, version, source };
}

function prepareMaterialUpload(lease: string, sourceId: string, version: string, source: Material) {
    if (!source.parent.isCurrent()) {
        throw new Error(`Native clip source "${sourceId}" publication changed before upload`);
    }
    // No await between authentication, reading PCM and handing the
    // owned raw bytes to IPC. Native material is immutable afterward.
    const { parent, span } = source;
    const window = span.start === 0 && span.end === parent.descriptor.frames ? undefined : span;
    const material = interleaveAudioBufferPcm({ sourceId, buffer: parent.buffer, window });
    return {
        lease,
        sampleId: sourceId,
        version,
        sampleRate: source.descriptor.sampleRate,
        channels: material.channels,
        pcm: material.pcm,
    };
}

async function releaseClaim(transport: NativeGraphTransport, claims: Set<Claim>, claim: Claim): Promise<void> {
    if (!claims.delete(claim)) {
        return;
    }
    await control(transport, { action: 'release', lease: claim.lease });
}

function readAcceptedContext(owner: Owner, closed: boolean, accepted: Claim | undefined): Readonly<{ lease: string }> {
    requireOpen(owner, closed);
    if (!accepted) {
        throw new Error('Native timeline consumer has no accepted material lease');
    }
    return { lease: accepted.lease };
}

function createConsumer(
    transport: NativeGraphTransport,
    owner: Owner = currentOwner,
    mode: ConsumerMode = 'whole'
): MaterialConsumer {
    let closed = false;
    let accepted: Claim | undefined;
    const claims = new Set<Claim>();
    let tail: Promise<unknown> = Promise.resolve();

    const release = (claim: Claim): Promise<void> => releaseClaim(transport, claims, claim);

    const consumer: MaterialConsumer = {
        capture(commands: readonly AudioGraphCommand[]): ReadonlyMap<string, CapturedMaterial> {
            return captureSources(commands, owner, closed);
        },
        assertOpen: (): void => requireOpen(owner, closed),
        assertCurrent(claim: Claim): void {
            requireOpen(owner, closed);
            assertCurrent(claim.requireCurrent);
        },
        isClosed: (): boolean => owner.closed || closed,
        run<Result>(operation: () => Promise<Result>): Promise<Result> {
            // Admission is visible to project retirement before queued work awaits.
            const pending = tail.then(async () => {
                requireOpen(owner, closed);
                return operation();
            });
            tail = pending.catch(() => undefined);
            return track(owner, pending);
        },
        async prepare(
            commands: readonly AudioGraphCommand[],
            replace = false,
            captured: ReadonlyMap<string, CapturedMaterial> = consumer.capture(commands)
        ): Promise<Claim> {
            requireOpen(owner, closed);
            const { sources, parents, placements, requireCurrent } = prepareSources(
                commands,
                replace,
                accepted,
                captured,
                mode,
                owner.primed
            );
            const nativeOwner = await open(owner, transport);
            requireOpen(owner, closed);
            const receipt = await control(transport, {
                action: 'prepare',
                owner: nativeOwner,
                materials: Array.from(sources.values(), (row) => row.descriptor),
            });
            const lease = token(receipt.lease);
            const sent = new Set<string>();
            const sampleIds: string[] = [];
            const claim: Claim = { lease, sources, parents, placements, requireCurrent, sampleIds };
            claims.add(claim);
            try {
                requireOpen(owner, closed);
                if (!Array.isArray(receipt.missing)) {
                    throw new TypeError('Native timeline lease has no missing-material receipt');
                }
                const seen = new Set<string>();
                for (const value of receipt.missing) {
                    const { sourceId, version, source } = readMissingMaterial(value, sources, seen);
                    requireOpen(owner, closed);
                    if (!transport.registerTimelineMaterial) {
                        throw new Error('Native host does not support fenced timeline upload');
                    }
                    const upload = prepareMaterialUpload(lease, sourceId, version, source);
                    try {
                        await transport.registerTimelineMaterial(upload);
                    } catch (error) {
                        throw new Error(
                            `register_timeline_material "${sourceId}": ${error instanceof Error ? error.message : String(error)}`,
                            { cause: error }
                        );
                    }
                    requireOpen(owner, closed);
                    sent.add(sourceId);
                }
                sampleIds.push(...sent);
                return claim;
            } catch (error) {
                await release(claim);
                throw error;
            }
        },
        async accept(claim: Claim): Promise<void> {
            requireOpen(owner, closed);
            if (mode === 'prime') {
                assertCurrent(claim.requireCurrent);
            }
            const previous = accepted;
            if (previous) {
                accepted = undefined;
                if (mode === 'prime') {
                    owner.primed = undefined;
                }
                await release(previous);
            }
            requireOpen(owner, closed);
            if (mode === 'prime') {
                assertCurrent(claim.requireCurrent);
                owner.primed = claim;
            }
            accepted = claim;
        },
        decline: release,
        context: () => readAcceptedContext(owner, closed, accepted),
        dispose(): void {
            if (closed) {
                return;
            }
            closed = true;
            accepted = undefined;
            if (mode === 'prime') {
                owner.primed = undefined;
            }
            owner.consumers.delete(consumer);
            // Each release is tracked, so project completion cannot hide a failed
            // bridge cleanup behind a fire-and-forget dispose signature.
            for (const claim of claims) {
                track(owner, release(claim)).catch((error: unknown) => {
                    logger.warn(new Error('Native timeline consumer release failed', { cause: error }));
                });
            }
        },
    };
    requireOpen(owner);
    owner.consumers.add(consumer);
    return consumer;
}

async function untilDeadline<Result>(promise: Promise<Result>, deadline: number): Promise<Result> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(
                    () => reject(new Error('Native timeline retirement did not reach its last reader')),
                    Math.max(0, deadline - Date.now())
                );
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

function retire(owner: Owner = currentOwner): Promise<void> {
    if (owner.retirement) {
        return owner.retirement;
    }
    owner.closed = true;
    if (owner === currentOwner) {
        currentOwner = newOwner();
    }
    for (const consumer of owner.consumers) {
        consumer.dispose();
    }
    const deadline = Date.now() + RETIREMENT_TIMEOUT_MS;
    owner.retirement = (async () => {
        if (!owner.native || !owner.transport) {
            await untilDeadline(Promise.allSettled([...owner.pending]), deadline);
            return;
        }
        const nativeOwner = await untilDeadline(owner.native, deadline);
        // Close natively before draining renderer work. An upload already in IPC
        // cannot resurrect this generation when it eventually reaches the pool.
        let receipt = await untilDeadline(control(owner.transport, { action: 'retire', owner: nativeOwner }), deadline);
        await untilDeadline(Promise.allSettled([...owner.pending]), deadline);
        while (true) {
            if (
                typeof receipt.complete !== 'boolean' ||
                typeof receipt.remainingReaders !== 'number' ||
                typeof receipt.pendingFence !== 'boolean'
            ) {
                throw new TypeError('Native timeline retirement returned a malformed last-reader witness');
            }
            if (receipt.complete) {
                if (receipt.remainingReaders !== 0 || receipt.pendingFence) {
                    throw new Error('Native timeline retirement contradicts its last-reader witness');
                }
                break;
            }
            await untilDeadline(new Promise<void>((resolve) => setTimeout(resolve, RETIREMENT_POLL_MS)), deadline);
            receipt = await untilDeadline(control(owner.transport, { action: 'retire', owner: nativeOwner }), deadline);
        }
    })();
    return owner.retirement;
}

/** Shared runtime only. Every reuse is re-admitted by the native pool. */
export const nativeTimelineMaterialLeases = {
    captureOwner: (): Owner => currentOwner,
    ownSnapshot,
    capture: captureSources,
    createConsumer,
    retire,
};
