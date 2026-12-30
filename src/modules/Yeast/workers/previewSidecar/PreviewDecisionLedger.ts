import { YEAST_PREVIEW_CAPACITY } from '../../models/YeastPreviewSnapshot';

import type { MidiEvent } from '../../models/MidiEvent';
import type { PreviewRouteLedger } from './PreviewRouteLedger';

export type PreviewDecisionRecord = Readonly<{
    timeSamples: number;
    durationSamples: number;
    pitch: number;
    velocity: number;
    probability: number | null;
    realized: boolean;
    processorId: string;
    trackId: string;
    event?: MidiEvent;
}>;

export type PreviewDecisionHost = Readonly<{
    isCaptureRequested(): boolean;
    recordDrop(): void;
    readPageDroppedEvents(): number;
    writePageDroppedEvents(count: number): void;
    readRouteDeferredDrops(routeIndex: number): number;
    writeRouteDeferredDrops(routeIndex: number, count: number): void;
}>;

const LOST_DECISION = -2;
const LOST_LINEAGE_TOKEN = -1;

/** Decision records, event lineage, retained lineage and transformation checkpoints. */
export class PreviewDecisionLedger {
    private readonly decisionTimeSamples = new Float64Array(YEAST_PREVIEW_CAPACITY);
    private readonly decisionDurationSamples = new Float64Array(YEAST_PREVIEW_CAPACITY);
    private readonly decisionPitch = new Uint8Array(YEAST_PREVIEW_CAPACITY);
    private readonly decisionVelocity = new Float64Array(YEAST_PREVIEW_CAPACITY);
    private readonly decisionProbability = new Float64Array(YEAST_PREVIEW_CAPACITY);
    private readonly decisionHasProbability = new Uint8Array(YEAST_PREVIEW_CAPACITY);
    private readonly decisionRealized = new Uint8Array(YEAST_PREVIEW_CAPACITY);
    private readonly decisionSequence = new Float64Array(YEAST_PREVIEW_CAPACITY);
    private readonly decisionTrackId = Array.from({ length: YEAST_PREVIEW_CAPACITY }, () => '');
    private readonly decisionProcessorId = Array.from({ length: YEAST_PREVIEW_CAPACITY }, () => '');
    private readonly unrealizedOrder = new Int32Array(YEAST_PREVIEW_CAPACITY);

    private readonly lineageEventA: Array<MidiEvent | undefined> = Array.from(
        { length: YEAST_PREVIEW_CAPACITY },
        () => undefined
    );
    private readonly lineageEventB: Array<MidiEvent | undefined> = Array.from(
        { length: YEAST_PREVIEW_CAPACITY },
        () => undefined
    );
    private readonly lineageDecisionA = new Int32Array(YEAST_PREVIEW_CAPACITY);
    private readonly lineageDecisionB = new Int32Array(YEAST_PREVIEW_CAPACITY);

    private readonly retainedActive = new Uint8Array(YEAST_PREVIEW_CAPACITY);
    private readonly retainedGeneration = new Float64Array(YEAST_PREVIEW_CAPACITY);
    private readonly retainedReferences = new Uint16Array(YEAST_PREVIEW_CAPACITY);
    private readonly retainedDurationSamples = new Float64Array(YEAST_PREVIEW_CAPACITY);
    private readonly retainedProbability = new Float64Array(YEAST_PREVIEW_CAPACITY);
    private readonly retainedHasProbability = new Uint8Array(YEAST_PREVIEW_CAPACITY);
    private readonly retainedProcessorId = Array.from({ length: YEAST_PREVIEW_CAPACITY }, () => '');
    private readonly retainedRackId = Array.from({ length: YEAST_PREVIEW_CAPACITY }, () => '');
    private readonly retainedRouteId = Array.from({ length: YEAST_PREVIEW_CAPACITY }, () => '');
    private readonly retainedTrackId = Array.from({ length: YEAST_PREVIEW_CAPACITY }, () => '');
    private readonly retainedOccurrenceId = Array.from<string | undefined>({ length: YEAST_PREVIEW_CAPACITY });
    private readonly retainedCaptureEpoch = new Float64Array(YEAST_PREVIEW_CAPACITY);

    private readonly retainedCheckpointSlot = new Int32Array(YEAST_PREVIEW_CAPACITY);
    private readonly retainedCheckpointActive = new Uint8Array(YEAST_PREVIEW_CAPACITY);
    private readonly retainedCheckpointGeneration = new Float64Array(YEAST_PREVIEW_CAPACITY);
    private readonly retainedCheckpointReferences = new Uint16Array(YEAST_PREVIEW_CAPACITY);
    private readonly retainedCheckpointDurationSamples = new Float64Array(YEAST_PREVIEW_CAPACITY);
    private readonly retainedCheckpointProbability = new Float64Array(YEAST_PREVIEW_CAPACITY);
    private readonly retainedCheckpointHasProbability = new Uint8Array(YEAST_PREVIEW_CAPACITY);
    private readonly retainedCheckpointProcessorId = Array.from({ length: YEAST_PREVIEW_CAPACITY }, () => '');
    private readonly retainedCheckpointRackId = Array.from({ length: YEAST_PREVIEW_CAPACITY }, () => '');
    private readonly retainedCheckpointRouteId = Array.from({ length: YEAST_PREVIEW_CAPACITY }, () => '');
    private readonly retainedCheckpointTrackId = Array.from({ length: YEAST_PREVIEW_CAPACITY }, () => '');
    private readonly retainedCheckpointOccurrenceId = Array.from<string | undefined>({
        length: YEAST_PREVIEW_CAPACITY,
    });
    private readonly retainedCheckpointCaptureEpoch = new Float64Array(YEAST_PREVIEW_CAPACITY);

    private decisionCount = 0;
    private nextDecisionSequence = 0;
    private nextRetainedGeneration = 1;
    private lineageUsesA = true;
    private lineageCount = 0;
    private nextLineageCount = 0;
    private processorTransformationActive = false;
    private lineageCompromised = false;
    private retainedCheckpointCount = 0;
    private processorCheckpointDecisionCount = 0;
    private processorCheckpointNextDecisionSequence = 0;
    private processorCheckpointNextRetainedGeneration = 0;
    private processorCheckpointPageDroppedEvents = 0;
    private processorCheckpointDeferredDrops = 0;
    private processorCheckpointRouteIndex = -1;
    private processorCheckpointLineageCompromised = false;

    constructor(
        private readonly routes: PreviewRouteLedger,
        private readonly host: PreviewDecisionHost
    ) {}

    beginBlockReset(): void {
        this.decisionCount = 0;
        this.lineageUsesA = true;
        this.lineageCount = 0;
        this.nextLineageCount = 0;
        this.processorTransformationActive = false;
        this.lineageCompromised = false;
    }

    beginProcessorTransformation(): void {
        if (!this.host.isCaptureRequested()) {
            return;
        }
        this.processorCheckpointDecisionCount = this.decisionCount;
        this.processorCheckpointNextDecisionSequence = this.nextDecisionSequence;
        this.processorCheckpointNextRetainedGeneration = this.nextRetainedGeneration;
        this.processorCheckpointPageDroppedEvents = this.host.readPageDroppedEvents();
        this.processorCheckpointRouteIndex = this.routes.currentRouteIndex;
        this.processorCheckpointDeferredDrops = 0;
        if (this.processorCheckpointRouteIndex !== -1) {
            this.processorCheckpointDeferredDrops = this.host.readRouteDeferredDrops(
                this.processorCheckpointRouteIndex
            );
        }
        this.processorCheckpointLineageCompromised = this.lineageCompromised;
        this.retainedCheckpointCount = 0;
        this.nextLineageCount = 0;
        this.processorTransformationActive = true;
    }

    transferDecisionLineage(source: MidiEvent, target: MidiEvent): void {
        if (!this.host.isCaptureRequested() || !this.processorTransformationActive) {
            return;
        }
        const decision = this.findLineageDecision(source);
        if (decision !== -1) {
            this.appendNextLineage(target, decision);
        }
    }

    retainDecisionLineage(source: MidiEvent, references = 1): number | undefined {
        if (!this.host.isCaptureRequested() || !this.processorTransformationActive) {
            return undefined;
        }
        const decision = this.findLineageDecision(source);
        if (decision === -1) {
            if (this.lineageCompromised) {
                return LOST_LINEAGE_TOKEN;
            }
            return undefined;
        }
        if (decision === LOST_DECISION) {
            return LOST_LINEAGE_TOKEN;
        }
        if (references <= 0) {
            return LOST_LINEAGE_TOKEN;
        }
        for (let slot = 0; slot < YEAST_PREVIEW_CAPACITY; slot++) {
            if (this.retainedActive[slot] === 1) {
                continue;
            }
            this.checkpointRetainedSlot(slot);
            const generation = this.nextRetainedGeneration++;
            this.retainedActive[slot] = 1;
            this.retainedGeneration[slot] = generation;
            this.retainedReferences[slot] = Math.max(1, Math.min(65535, references));
            this.retainedDurationSamples[slot] = this.durationSamplesAt(decision);
            this.retainedProbability[slot] = this.probabilityAt(decision);
            this.retainedHasProbability[slot] = this.probabilityPresenceAt(decision);
            this.retainedProcessorId[slot] = this.processorIdAt(decision);
            this.retainedRackId[slot] = this.routes.currentRackId;
            this.retainedRouteId[slot] = this.routes.currentRouteId;
            this.retainedTrackId[slot] = this.routes.currentTrackId;
            this.retainedOccurrenceId[slot] = this.routes.clipOccurrenceId(source.trackId);
            this.retainedCaptureEpoch[slot] = this.routes.currentCaptureEpoch();
            return generation * YEAST_PREVIEW_CAPACITY + slot + 1;
        }
        return LOST_LINEAGE_TOKEN;
    }

    restoreDecisionLineage(lineage: number, target: MidiEvent, durationSamples?: number): void {
        if (target.kind.type !== 'noteOn') {
            return;
        }
        if (lineage === LOST_LINEAGE_TOKEN) {
            this.appendNextLineage(target, LOST_DECISION);
            return;
        }
        const slot = (lineage - 1) % YEAST_PREVIEW_CAPACITY;
        const generation = Math.floor((lineage - 1) / YEAST_PREVIEW_CAPACITY);
        const trackId = target.trackId ?? this.routes.currentTrackId;
        if (
            slot < 0 ||
            this.retainedActive[slot] !== 1 ||
            this.retainedGeneration[slot] !== generation ||
            !this.retainedLineageMatchesCurrentRoute(slot, trackId)
        ) {
            this.releaseDecisionLineage(lineage);
            this.appendNextLineage(target, LOST_DECISION);
            return;
        }
        this.recordDecision({
            timeSamples: target.timeSamples,
            durationSamples: durationSamples ?? this.retainedDurationSamples[slot] ?? 0,
            pitch: target.kind.note,
            velocity: target.kind.velocity,
            probability: this.retainedProbabilityOrNull(slot),
            realized: true,
            processorId: this.retainedProcessorId[slot] ?? '',
            trackId,
            event: target,
        });
        this.releaseDecisionLineage(lineage);
    }

    releaseDecisionLineage(lineage: number, references = 1): void {
        if (lineage <= 0) {
            return;
        }
        const slot = (lineage - 1) % YEAST_PREVIEW_CAPACITY;
        const generation = Math.floor((lineage - 1) / YEAST_PREVIEW_CAPACITY);
        if (this.retainedActive[slot] !== 1 || this.retainedGeneration[slot] !== generation) {
            return;
        }
        const remaining = Math.max(0, (this.retainedReferences[slot] ?? 0) - references);
        this.checkpointRetainedSlot(slot);
        this.retainedReferences[slot] = remaining;
        if (remaining === 0) {
            this.retainedActive[slot] = 0;
            this.retainedProcessorId[slot] = '';
            this.retainedRackId[slot] = '';
            this.retainedRouteId[slot] = '';
            this.retainedTrackId[slot] = '';
            this.retainedOccurrenceId[slot] = undefined;
        }
    }

    finishProcessorTransformation(output: readonly MidiEvent[]): void {
        if (!this.host.isCaptureRequested() || !this.processorTransformationActive) {
            return;
        }
        for (const event of output) {
            if (this.findNextLineageDecision(event) !== -1) {
                continue;
            }
            const decision = this.findLineageDecision(event);
            if (decision !== -1) {
                this.appendNextLineage(event, decision);
            }
        }
        this.lineageUsesA = !this.lineageUsesA;
        this.lineageCount = this.nextLineageCount;
        this.nextLineageCount = 0;
        this.retainedCheckpointCount = 0;
        this.processorTransformationActive = false;
    }

    cancelProcessorTransformation(): void {
        if (!this.host.isCaptureRequested() || !this.processorTransformationActive) {
            return;
        }
        this.decisionCount = this.processorCheckpointDecisionCount;
        this.nextDecisionSequence = this.processorCheckpointNextDecisionSequence;
        this.nextRetainedGeneration = this.processorCheckpointNextRetainedGeneration;
        this.host.writePageDroppedEvents(this.processorCheckpointPageDroppedEvents);
        if (this.processorCheckpointRouteIndex !== -1) {
            this.host.writeRouteDeferredDrops(
                this.processorCheckpointRouteIndex,
                this.processorCheckpointDeferredDrops
            );
        }
        this.lineageCompromised = this.processorCheckpointLineageCompromised;
        for (let checkpoint = this.retainedCheckpointCount - 1; checkpoint >= 0; checkpoint--) {
            this.restoreRetainedCheckpoint(checkpoint);
        }
        this.retainedCheckpointCount = 0;
        this.nextLineageCount = 0;
        this.processorTransformationActive = false;
    }

    recordDecision(request: PreviewDecisionRecord): void {
        if (!this.host.isCaptureRequested()) {
            return;
        }
        const lineageEvent = this.lineageEventFor(request);
        if (this.decisionCount === YEAST_PREVIEW_CAPACITY) {
            if (lineageEvent !== undefined) {
                this.lineageCompromised = true;
                this.appendNextLineage(lineageEvent, LOST_DECISION);
            } else {
                this.host.recordDrop();
            }
            return;
        }
        const slot = this.decisionCount++;
        this.decisionTimeSamples[slot] = request.timeSamples;
        this.decisionDurationSamples[slot] = request.durationSamples;
        this.decisionPitch[slot] = request.pitch;
        this.decisionVelocity[slot] = request.velocity;
        this.decisionProbability[slot] = request.probability ?? 0;
        this.decisionHasProbability[slot] = request.probability === null ? 0 : 1;
        this.decisionRealized[slot] = request.realized ? 1 : 0;
        this.decisionSequence[slot] = this.nextDecisionSequence++;
        this.decisionTrackId[slot] = request.trackId;
        this.decisionProcessorId[slot] = request.processorId;
        if (lineageEvent !== undefined) {
            this.appendNextLineage(lineageEvent, slot);
        }
    }

    invalidateRouteRetained(rackId: string, routeId: string): void {
        for (let index = 0; index < YEAST_PREVIEW_CAPACITY; index++) {
            if (
                this.retainedActive[index] === 1 &&
                this.retainedRackId[index] === rackId &&
                this.retainedRouteId[index] === routeId
            ) {
                this.retainedActive[index] = 0;
                this.retainedReferences[index] = 0;
                this.retainedProcessorId[index] = '';
                this.retainedRackId[index] = '';
                this.retainedRouteId[index] = '';
                this.retainedTrackId[index] = '';
                this.retainedOccurrenceId[index] = undefined;
            }
        }
    }

    clearRetained(): void {
        this.retainedActive.fill(0);
        this.retainedReferences.fill(0);
        this.retainedOccurrenceId.fill(undefined);
    }

    hasDecision(decision: number): boolean {
        return decision >= 0;
    }

    isLostDecision(decision: number): boolean {
        return decision === LOST_DECISION;
    }

    isLineageCompromised(): boolean {
        return this.lineageCompromised;
    }

    probabilityOrNull(decision: number): number | null {
        if ((this.decisionHasProbability[decision] ?? 0) === 0) {
            return null;
        }
        return this.decisionProbability[decision] ?? 0;
    }

    probabilityAt(decision: number): number {
        return this.decisionProbability[decision] ?? 0;
    }

    probabilityPresenceAt(decision: number): number {
        return this.decisionHasProbability[decision] ?? 0;
    }

    durationSamplesAt(decision: number): number {
        return this.decisionDurationSamples[decision] ?? 0;
    }

    timeSamplesAt(decision: number): number {
        return this.decisionTimeSamples[decision] ?? 0;
    }

    pitchAt(decision: number): number {
        return this.decisionPitch[decision] ?? 0;
    }

    velocityAt(decision: number): number {
        return this.decisionVelocity[decision] ?? 0;
    }

    processorIdAt(decision: number): string {
        return this.decisionProcessorId[decision] ?? '';
    }

    trackIdAt(decision: number): string {
        return this.decisionTrackId[decision] ?? '';
    }

    decisionForEvent(event: MidiEvent): number {
        return this.findLineageDecision(event);
    }

    sequenceForEvent(decision: number): number {
        if (decision < 0) {
            return this.nextDecisionSequence++;
        }
        return this.decisionSequence[decision] ?? 0;
    }

    sortUnrealizedDecisions(): number {
        let count = 0;
        for (let decision = 0; decision < this.decisionCount; decision++) {
            if (this.decisionRealized[decision] === 0) {
                this.unrealizedOrder[count++] = decision;
            }
        }
        for (let index = 1; index < count; index++) {
            const decision = this.unrealizedOrder[index];
            if (decision === undefined) {
                continue;
            }
            let insertion = index;
            while (insertion > 0) {
                const previous = this.unrealizedOrder[insertion - 1];
                if (previous === undefined || !(this.compareDecisions(decision, previous) < 0)) {
                    break;
                }
                this.unrealizedOrder[insertion] = previous;
                insertion -= 1;
            }
            this.unrealizedOrder[insertion] = decision;
        }
        return count;
    }

    unrealizedDecisionAt(index: number): number {
        return this.unrealizedOrder[index] ?? -1;
    }

    decisionPrecedesEvent(decision: number, eventTimeSamples: number, eventSequence: number): boolean {
        const timeDifference = (this.decisionTimeSamples[decision] ?? 0) - eventTimeSamples;
        if (timeDifference !== 0) {
            return timeDifference < 0;
        }
        return (this.decisionSequence[decision] ?? 0) < eventSequence;
    }

    private compareDecisions(alpha: number, beta: number): number {
        const timeDifference = (this.decisionTimeSamples[alpha] ?? 0) - (this.decisionTimeSamples[beta] ?? 0);
        if (timeDifference !== 0) {
            return timeDifference;
        }
        return (this.decisionSequence[alpha] ?? 0) - (this.decisionSequence[beta] ?? 0);
    }

    private retainedProbabilityOrNull(slot: number): number | null {
        if ((this.retainedHasProbability[slot] ?? 0) === 0) {
            return null;
        }
        return this.retainedProbability[slot] ?? 0;
    }

    private retainedLineageMatchesCurrentRoute(slot: number, eventTrackId: string): boolean {
        const trackId = this.routes.captureTrackId(eventTrackId);
        const routeIndex = this.routes.findRouteForTrack(trackId);
        if (routeIndex === -1) {
            return false;
        }
        return (
            this.retainedRackId[slot] === this.routes.rackIdForRoute(routeIndex) &&
            this.retainedRouteId[slot] === this.routes.routeIdForRouteIndex(routeIndex) &&
            this.retainedTrackId[slot] === trackId &&
            this.retainedOccurrenceId[slot] === this.routes.clipOccurrenceId(eventTrackId) &&
            this.retainedCaptureEpoch[slot] === this.routes.routeCaptureEpochFor(routeIndex)
        );
    }

    private checkpointRetainedSlot(slot: number): void {
        if (!this.processorTransformationActive) {
            return;
        }
        for (let checkpoint = 0; checkpoint < this.retainedCheckpointCount; checkpoint++) {
            if (this.retainedCheckpointSlot[checkpoint] === slot) {
                return;
            }
        }
        if (this.retainedCheckpointCount === YEAST_PREVIEW_CAPACITY) {
            return;
        }
        const checkpoint = this.retainedCheckpointCount++;
        this.retainedCheckpointSlot[checkpoint] = slot;
        this.captureRetainedCheckpoint(checkpoint, slot);
    }

    private captureRetainedCheckpoint(checkpoint: number, slot: number): void {
        this.retainedCheckpointActive[checkpoint] = this.retainedActive[slot] ?? 0;
        this.retainedCheckpointGeneration[checkpoint] = this.retainedGeneration[slot] ?? 0;
        this.retainedCheckpointReferences[checkpoint] = this.retainedReferences[slot] ?? 0;
        this.retainedCheckpointDurationSamples[checkpoint] = this.retainedDurationSamples[slot] ?? 0;
        this.retainedCheckpointProbability[checkpoint] = this.retainedProbability[slot] ?? 0;
        this.retainedCheckpointHasProbability[checkpoint] = this.retainedHasProbability[slot] ?? 0;
        this.retainedCheckpointProcessorId[checkpoint] = this.retainedProcessorId[slot] ?? '';
        this.retainedCheckpointRackId[checkpoint] = this.retainedRackId[slot] ?? '';
        this.retainedCheckpointRouteId[checkpoint] = this.retainedRouteId[slot] ?? '';
        this.retainedCheckpointTrackId[checkpoint] = this.retainedTrackId[slot] ?? '';
        this.retainedCheckpointOccurrenceId[checkpoint] = this.retainedOccurrenceId[slot];
        this.retainedCheckpointCaptureEpoch[checkpoint] = this.retainedCaptureEpoch[slot] ?? 0;
    }

    private restoreRetainedCheckpoint(checkpoint: number): void {
        const slot = this.retainedCheckpointSlot[checkpoint] ?? 0;
        this.restoreRetainedCheckpointValues(checkpoint, slot);
    }

    private restoreRetainedCheckpointValues(checkpoint: number, slot: number): void {
        this.retainedActive[slot] = this.retainedCheckpointActive[checkpoint] ?? 0;
        this.retainedGeneration[slot] = this.retainedCheckpointGeneration[checkpoint] ?? 0;
        this.retainedReferences[slot] = this.retainedCheckpointReferences[checkpoint] ?? 0;
        this.retainedDurationSamples[slot] = this.retainedCheckpointDurationSamples[checkpoint] ?? 0;
        this.retainedProbability[slot] = this.retainedCheckpointProbability[checkpoint] ?? 0;
        this.retainedHasProbability[slot] = this.retainedCheckpointHasProbability[checkpoint] ?? 0;
        this.retainedProcessorId[slot] = this.retainedCheckpointProcessorId[checkpoint] ?? '';
        this.retainedRackId[slot] = this.retainedCheckpointRackId[checkpoint] ?? '';
        this.retainedRouteId[slot] = this.retainedCheckpointRouteId[checkpoint] ?? '';
        this.retainedTrackId[slot] = this.retainedCheckpointTrackId[checkpoint] ?? '';
        this.retainedOccurrenceId[slot] = this.retainedCheckpointOccurrenceId[checkpoint];
        this.retainedCaptureEpoch[slot] = this.retainedCheckpointCaptureEpoch[checkpoint] ?? 0;
    }

    private lineageEventFor(request: PreviewDecisionRecord): MidiEvent | undefined {
        if (!request.realized || !request.event || !this.processorTransformationActive) {
            return undefined;
        }
        return request.event;
    }

    private findLineageDecision(event: MidiEvent): number {
        let events = this.lineageEventB;
        let decisions = this.lineageDecisionB;
        if (this.lineageUsesA) {
            events = this.lineageEventA;
            decisions = this.lineageDecisionA;
        }
        for (let index = this.lineageCount - 1; index >= 0; index--) {
            if (events[index] === event) {
                return decisions[index] ?? -1;
            }
        }
        return -1;
    }

    private findNextLineageDecision(event: MidiEvent): number {
        let events = this.lineageEventA;
        let decisions = this.lineageDecisionA;
        if (this.lineageUsesA) {
            events = this.lineageEventB;
            decisions = this.lineageDecisionB;
        }
        for (let index = this.nextLineageCount - 1; index >= 0; index--) {
            if (events[index] === event) {
                return decisions[index] ?? -1;
            }
        }
        return -1;
    }

    private appendNextLineage(event: MidiEvent, decision: number): void {
        if (this.nextLineageCount === YEAST_PREVIEW_CAPACITY) {
            this.lineageCompromised = true;
            return;
        }
        let events = this.lineageEventA;
        let decisions = this.lineageDecisionA;
        if (this.lineageUsesA) {
            events = this.lineageEventB;
            decisions = this.lineageDecisionB;
        }
        const slot = this.nextLineageCount++;
        events[slot] = event;
        decisions[slot] = decision;
    }
}
