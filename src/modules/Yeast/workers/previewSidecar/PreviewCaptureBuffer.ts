import {
    YEAST_PREVIEW_CAPACITY,
    YEAST_PREVIEW_CLOSED_PHASE,
    YEAST_PREVIEW_OPEN_PHASE,
    YEAST_PREVIEW_REALIZED_FLAG,
} from '../../models/YeastPreviewSnapshot';

import type { MidiEvent } from '../../models/MidiEvent';
import type { YeastPreviewPackedPage } from '../../models/YeastPreviewSnapshot';
import type { PreviewDecisionLedger } from './PreviewDecisionLedger';
import type { PreviewDeferredEvents } from './PreviewDeferredEvents';
import type { PreviewRouteLedger } from './PreviewRouteLedger';

type NoteOff = Extract<MidiEvent['kind'], { type: 'noteOff' }>;

type PreviewPageEvent = Readonly<{
    eventId: number;
    phase: number;
    beatTime: number;
    durationBeats: number;
    pitch: number;
    velocity: number;
    probability: number | null;
    realized: boolean;
    processorId: string;
    provenanceFlags: number;
    routeIndex: number;
    trackId: string;
}>;

export type PreviewCapturePageStart = Readonly<{
    rackId: string;
    routeId: string;
    trackId: string;
    projectionVersion: number;
    reset: boolean;
    deferredDrops: number;
}>;

function createPreviewPage(): YeastPreviewPackedPage {
    return {
        rackId: '',
        routeId: '',
        trackId: '',
        projectionVersion: 0,
        reset: false,
        count: 0,
        provenanceCount: 0,
        droppedEvents: 0,
        eventId: new Float64Array(YEAST_PREVIEW_CAPACITY),
        phase: new Uint8Array(YEAST_PREVIEW_CAPACITY),
        beatTime: new Float64Array(YEAST_PREVIEW_CAPACITY),
        durationBeats: new Float64Array(YEAST_PREVIEW_CAPACITY),
        pitch: new Uint8Array(YEAST_PREVIEW_CAPACITY),
        velocity: new Float64Array(YEAST_PREVIEW_CAPACITY),
        probability: new Float64Array(YEAST_PREVIEW_CAPACITY),
        flags: new Uint8Array(YEAST_PREVIEW_CAPACITY),
        rackIds: Array.from({ length: YEAST_PREVIEW_CAPACITY }, () => ''),
        routeIds: Array.from({ length: YEAST_PREVIEW_CAPACITY }, () => ''),
        trackIds: Array.from({ length: YEAST_PREVIEW_CAPACITY }, () => ''),
        processorId: Array.from({ length: YEAST_PREVIEW_CAPACITY }, () => ''),
        provenanceEventCount: new Uint16Array(YEAST_PREVIEW_CAPACITY),
        provenanceFlags: new Uint8Array(YEAST_PREVIEW_CAPACITY),
        provenanceProcessorId: Array.from({ length: YEAST_PREVIEW_CAPACITY }, () => ''),
    };
}

/** Packed page, pending voices, processor origins and terminal-event capture. */
export class PreviewCaptureBuffer {
    private readonly page = createPreviewPage();
    private readonly pendingEventId = new Float64Array(YEAST_PREVIEW_CAPACITY);
    private readonly pendingBeatTime = new Float64Array(YEAST_PREVIEW_CAPACITY);
    private readonly pendingPitch = new Uint8Array(YEAST_PREVIEW_CAPACITY);
    private readonly pendingVelocity = new Float64Array(YEAST_PREVIEW_CAPACITY);
    private readonly pendingChannel = new Uint8Array(YEAST_PREVIEW_CAPACITY);
    private readonly pendingSequence = new Float64Array(YEAST_PREVIEW_CAPACITY);
    private readonly pendingProbability = new Float64Array(YEAST_PREVIEW_CAPACITY);
    private readonly pendingHasProbability = new Uint8Array(YEAST_PREVIEW_CAPACITY);
    private readonly pendingDurationBeats = new Float64Array(YEAST_PREVIEW_CAPACITY);
    private readonly pendingFlags = new Uint8Array(YEAST_PREVIEW_CAPACITY);
    private readonly pendingCaptureEpoch = new Float64Array(YEAST_PREVIEW_CAPACITY);
    private readonly pendingRackId = Array.from({ length: YEAST_PREVIEW_CAPACITY }, () => '');
    private readonly pendingRouteId = Array.from({ length: YEAST_PREVIEW_CAPACITY }, () => '');
    private readonly pendingTrackId = Array.from({ length: YEAST_PREVIEW_CAPACITY }, () => '');
    private readonly pendingOccurrenceId = Array.from<string | undefined>({ length: YEAST_PREVIEW_CAPACITY });
    private readonly pendingNoteInstanceId = Array.from<string | undefined>({ length: YEAST_PREVIEW_CAPACITY });
    private readonly pendingProcessorId = Array.from({ length: YEAST_PREVIEW_CAPACITY }, () => '');

    private readonly originEvents: Array<MidiEvent | undefined> = Array.from(
        { length: YEAST_PREVIEW_CAPACITY },
        () => undefined
    );
    private readonly originFlags = new Uint8Array(YEAST_PREVIEW_CAPACITY);
    private readonly originProcessorId = Array.from({ length: YEAST_PREVIEW_CAPACITY }, () => '');

    private pendingCount = 0;
    private originCount = 0;
    private nextSequence = 0;
    private nextEventId = 0;
    private blockStartSamples = 0;
    private blockEndSamples = 0;
    private blockPpqPosition = 0;
    private samplesPerBeat = 0;
    private captureRequested = false;
    private captureBlock = false;
    private pageBusy = false;

    constructor(
        private readonly routes: PreviewRouteLedger,
        private readonly decisions: PreviewDecisionLedger,
        private readonly deferred: PreviewDeferredEvents
    ) {}

    beginBlockReset(): void {
        this.captureRequested = false;
        this.captureBlock = false;
        this.originCount = 0;
    }

    beginBlockClock(
        blockStartSamples: number,
        blockEndSamples: number,
        ppqPosition: number,
        samplesPerBeat: number
    ): void {
        this.blockStartSamples = blockStartSamples;
        this.blockEndSamples = blockEndSamples;
        this.blockPpqPosition = ppqPosition;
        this.samplesPerBeat = samplesPerBeat;
    }

    requestCapture(): void {
        this.captureRequested = true;
    }

    isPageBusy(): boolean {
        return this.pageBusy;
    }

    isCaptureRequested(): boolean {
        return this.captureRequested;
    }

    beginPage(start: PreviewCapturePageStart): void {
        this.page.rackId = start.rackId;
        this.page.routeId = start.routeId;
        this.page.trackId = start.trackId;
        this.page.projectionVersion = start.projectionVersion;
        this.page.reset = start.reset;
        this.page.count = 0;
        this.page.provenanceCount = 0;
        this.page.droppedEvents = start.deferredDrops;
        this.captureBlock = true;
    }

    takePage(): YeastPreviewPackedPage | undefined {
        const completedThisBlock = this.captureBlock;
        this.captureRequested = false;
        this.captureBlock = false;
        if (!completedThisBlock || this.pageBusy) {
            return undefined;
        }
        if (
            this.page.count === 0 &&
            this.page.provenanceCount === 0 &&
            this.page.droppedEvents === 0 &&
            !this.page.reset
        ) {
            return undefined;
        }
        this.pageBusy = true;
        return this.page;
    }

    releasePage(page: YeastPreviewPackedPage): void {
        if (page !== this.page || !this.pageBusy) {
            return;
        }
        this.pageBusy = false;
        this.page.count = 0;
        this.page.provenanceCount = 0;
        this.page.droppedEvents = 0;
        this.page.reset = false;
    }

    clearPending(): void {
        this.pendingCount = 0;
    }

    invalidateRoute(rackId: string, routeId: string): void {
        let index = 0;
        while (index < this.pendingCount) {
            if (this.pendingRackId[index] === rackId && this.pendingRouteId[index] === routeId) {
                this.removePending(index);
            } else {
                index += 1;
            }
        }
        this.deferred.invalidateRoute(rackId, routeId);
    }

    recordDrop(): void {
        if (this.captureBlock) {
            this.page.droppedEvents += 1;
            return;
        }
        if (this.routes.currentRouteIndex !== -1) {
            this.routes.incrementDeferredDrops(this.routes.currentRouteIndex);
        }
    }

    pageDroppedEvents(): number {
        return this.page.droppedEvents;
    }

    setPageDroppedEvents(count: number): void {
        this.page.droppedEvents = count;
    }

    beginProcessorEvents(): void {
        if (this.captureRequested) {
            this.originCount = 0;
        }
    }

    recordProcessorEvent(event: MidiEvent, processorId: string, provenanceFlags: number): void {
        if (
            !this.captureRequested ||
            this.originCount === YEAST_PREVIEW_CAPACITY ||
            (event.kind.type !== 'noteOn' && event.kind.type !== 'noteOff')
        ) {
            return;
        }
        const slot = this.originCount++;
        this.originEvents[slot] = event;
        this.originProcessorId[slot] = processorId;
        this.originFlags[slot] = provenanceFlags;
    }

    recordProcessorEvents(events: readonly MidiEvent[], processorId: string, provenanceFlags: number): void {
        if (!this.captureRequested) {
            return;
        }
        this.beginProcessorEvents();
        for (const event of events) {
            if (this.originCount === YEAST_PREVIEW_CAPACITY) {
                break;
            }
            this.recordProcessorEvent(event, processorId, provenanceFlags);
        }
    }

    recordProcessorProvenance(processorId: string, provenanceFlags: number, eventCount: number): void {
        if (!this.captureRequested || !this.captureBlock) {
            return;
        }
        for (let index = 0; index < this.page.provenanceCount; index++) {
            if (this.page.provenanceProcessorId[index] === processorId) {
                this.page.provenanceEventCount[index] = Math.min(
                    65535,
                    (this.page.provenanceEventCount[index] ?? 0) + eventCount
                );
                this.page.provenanceFlags[index] = (this.page.provenanceFlags[index] ?? 0) | provenanceFlags;
                return;
            }
        }
        if (this.page.provenanceCount === YEAST_PREVIEW_CAPACITY) {
            this.recordDrop();
            return;
        }
        const slot = this.page.provenanceCount++;
        this.page.provenanceProcessorId[slot] = processorId;
        this.page.provenanceEventCount[slot] = Math.min(65535, eventCount);
        this.page.provenanceFlags[slot] = provenanceFlags;
    }

    recordTerminalEvents(events: readonly MidiEvent[], fallbackTrackId: string): void {
        if (!this.captureRequested) {
            return;
        }
        const unrealizedCount = this.decisions.sortUnrealizedDecisions();
        let unrealizedIndex = 0;
        for (const event of events) {
            const trackId = this.routes.captureTrackId(event.trackId ?? fallbackTrackId);
            if (this.deferred.consumeMatching(event, trackId)) {
                continue;
            }
            if (!this.deferred.queueIfDeferred(event, trackId, this.blockEndSamples)) {
                this.recordDrop();
                continue;
            }
            const decision = this.decisions.decisionForEvent(event);
            const eventSequence = this.decisions.sequenceForEvent(decision);
            while (unrealizedIndex < unrealizedCount) {
                const unrealizedDecision = this.decisions.unrealizedDecisionAt(unrealizedIndex);
                if (!this.decisions.decisionPrecedesEvent(unrealizedDecision, event.timeSamples, eventSequence)) {
                    break;
                }
                this.recordUnrealizedDecision(unrealizedDecision);
                unrealizedIndex += 1;
            }
            this.recordTerminalEvent(event, trackId, decision);
        }
        while (unrealizedIndex < unrealizedCount) {
            this.recordUnrealizedDecision(this.decisions.unrealizedDecisionAt(unrealizedIndex));
            unrealizedIndex += 1;
        }
    }

    private recordTerminalEvent(event: MidiEvent, trackId: string, decision: number): void {
        if (event.kind.type === 'noteOn') {
            if (
                this.decisions.isLostDecision(decision) ||
                (!this.decisions.hasDecision(decision) && this.decisions.isLineageCompromised())
            ) {
                this.recordDrop();
                return;
            }
            if (!this.captureBlock) {
                this.recordDrop();
                return;
            }
            this.recordNoteOn(event, trackId, decision);
            return;
        }
        if (event.kind.type === 'noteOff') {
            const match = this.findPendingNote(event, trackId, event.kind);
            this.recordNoteOff(event.timeSamples, match);
        }
    }

    private recordNoteOn(event: MidiEvent, trackId: string, decision: number): void {
        if (event.kind.type !== 'noteOn') {
            return;
        }
        if (this.pendingCount === YEAST_PREVIEW_CAPACITY || this.page.count === YEAST_PREVIEW_CAPACITY) {
            this.recordDrop();
            return;
        }

        const eventId = this.nextEventId++;
        const beatTime = this.toBeatTime(event.timeSamples);
        const origin = this.findOrigin(event);
        const hasDecision = this.decisions.hasDecision(decision);
        let probability: number | null = null;
        if (hasDecision) {
            probability = this.decisions.probabilityOrNull(decision);
        }
        let durationBeats = 0;
        if (hasDecision) {
            durationBeats = Math.max(0, this.decisions.durationSamplesAt(decision) / this.samplesPerBeat);
        }
        const processorId = this.noteProcessorId(decision, origin);
        const flags = this.noteFlags(decision, origin);
        const routeIndex = this.routes.findRouteForTrack(trackId);
        const rackId = this.routes.rackIdForRoute(routeIndex);
        const routeId = this.routes.routeIdForTrack(routeIndex, trackId);

        const pendingSlot = this.pendingCount++;
        this.pendingEventId[pendingSlot] = eventId;
        this.pendingBeatTime[pendingSlot] = beatTime;
        this.pendingPitch[pendingSlot] = event.kind.note;
        this.pendingVelocity[pendingSlot] = event.kind.velocity;
        this.pendingChannel[pendingSlot] = event.kind.channel;
        this.pendingSequence[pendingSlot] = this.nextSequence++;
        this.pendingProbability[pendingSlot] = probability ?? 0;
        this.pendingHasProbability[pendingSlot] = probability === null ? 0 : 1;
        this.pendingDurationBeats[pendingSlot] = durationBeats;
        this.pendingFlags[pendingSlot] = flags;
        this.pendingCaptureEpoch[pendingSlot] = this.routes.routeCaptureEpochFor(routeIndex);
        this.pendingRackId[pendingSlot] = rackId;
        this.pendingRouteId[pendingSlot] = routeId;
        this.pendingTrackId[pendingSlot] = trackId;
        this.pendingOccurrenceId[pendingSlot] = this.routes.clipOccurrenceId(event.trackId);
        this.pendingNoteInstanceId[pendingSlot] = this.routes.noteInstanceIdFor(event);
        this.pendingProcessorId[pendingSlot] = processorId;

        const pageSlot = this.page.count++;
        this.writeEvent(pageSlot, {
            eventId,
            phase: YEAST_PREVIEW_OPEN_PHASE,
            beatTime,
            durationBeats,
            pitch: event.kind.note,
            velocity: event.kind.velocity,
            probability,
            realized: true,
            processorId,
            provenanceFlags: flags,
            routeIndex,
            trackId,
        });
    }

    private recordNoteOff(timeSamples: number, match: number): void {
        if (match === -1) {
            return;
        }
        if (!this.captureBlock || this.page.count === YEAST_PREVIEW_CAPACITY) {
            this.removePending(match);
            this.recordDrop();
            return;
        }

        const beatTime = this.pendingNumber(this.pendingBeatTime, match);
        const slot = this.page.count++;
        this.page.eventId[slot] = this.pendingNumber(this.pendingEventId, match);
        this.page.phase[slot] = YEAST_PREVIEW_CLOSED_PHASE;
        this.page.beatTime[slot] = beatTime;
        this.page.durationBeats[slot] = Math.max(0, this.toBeatTime(timeSamples) - beatTime);
        this.page.pitch[slot] = this.pendingNumber(this.pendingPitch, match);
        this.page.velocity[slot] = this.pendingNumber(this.pendingVelocity, match);
        this.page.probability[slot] = Number.NaN;
        if (this.pendingNumber(this.pendingHasProbability, match) === 1) {
            this.page.probability[slot] = this.pendingNumber(this.pendingProbability, match);
        }
        this.page.flags[slot] = YEAST_PREVIEW_REALIZED_FLAG | this.pendingNumber(this.pendingFlags, match);
        this.page.rackIds[slot] = this.pendingText(this.pendingRackId, match);
        this.page.routeIds[slot] = this.pendingText(this.pendingRouteId, match);
        this.page.trackIds[slot] = this.pendingText(this.pendingTrackId, match);
        this.page.processorId[slot] = this.pendingText(this.pendingProcessorId, match);
        this.removePending(match);
    }

    private findPendingNote(event: MidiEvent, trackId: string, note: NoteOff): number {
        const routeIndex = this.routes.findRouteForTrack(trackId);
        const rackId = this.routes.rackIdForRoute(routeIndex);
        const routeId = this.routes.routeIdForRouteIndex(routeIndex);
        const captureEpoch = this.routes.routeCaptureEpochFor(routeIndex);
        const occurrenceId = this.routes.clipOccurrenceId(event.trackId);
        const noteInstanceId = this.routes.noteInstanceIdFor(event);
        let match = -1;
        let matchSequence = Number.POSITIVE_INFINITY;
        for (let index = 0; index < this.pendingCount; index++) {
            if (
                this.matchesPendingVoice(index, note, occurrenceId, noteInstanceId) &&
                this.pendingTrackId[index] === trackId &&
                this.pendingRackId[index] === rackId &&
                this.pendingRouteId[index] === routeId &&
                this.pendingCaptureEpoch[index] === captureEpoch &&
                this.pendingNumber(this.pendingSequence, index) < matchSequence
            ) {
                match = index;
                matchSequence = this.pendingNumber(this.pendingSequence, index);
            }
        }
        return match;
    }

    private pendingNumber(values: Float64Array | Uint8Array, index: number): number {
        return values[index] ?? 0;
    }

    private pendingText(values: readonly string[], index: number): string {
        return values[index] ?? '';
    }

    private noteProcessorId(decision: number, origin: number): string {
        if (this.decisions.hasDecision(decision)) {
            return this.decisions.processorIdAt(decision);
        }
        if (origin === -1) {
            return '';
        }
        return this.originProcessorId[origin] ?? '';
    }

    private noteFlags(decision: number, origin: number): number {
        if (this.decisions.hasDecision(decision) || origin === -1) {
            return 0;
        }
        return this.originFlags[origin] ?? 0;
    }

    private matchesPendingVoice(
        index: number,
        note: NoteOff,
        occurrenceId: string | undefined,
        noteInstanceId: string | undefined
    ): boolean {
        return (
            this.pendingPitch[index] === note.note &&
            this.pendingChannel[index] === note.channel &&
            this.pendingOccurrenceId[index] === occurrenceId &&
            this.pendingNoteInstanceId[index] === noteInstanceId
        );
    }

    private findOrigin(event: MidiEvent): number {
        for (let index = this.originCount - 1; index >= 0; index--) {
            if (this.originEvents[index] === event) {
                return index;
            }
        }
        return -1;
    }

    private recordUnrealizedDecision(decision: number): void {
        if (!this.captureBlock || this.page.count === YEAST_PREVIEW_CAPACITY) {
            this.recordDrop();
            return;
        }
        const trackId = this.routes.captureTrackId(this.decisions.trackIdAt(decision));
        const routeIndex = this.routes.findRouteForTrack(trackId);
        const slot = this.page.count++;
        this.writeEvent(slot, {
            eventId: this.nextEventId++,
            phase: YEAST_PREVIEW_CLOSED_PHASE,
            beatTime: this.toBeatTime(this.decisions.timeSamplesAt(decision)),
            durationBeats: Math.max(0, this.decisions.durationSamplesAt(decision) / this.samplesPerBeat),
            pitch: this.decisions.pitchAt(decision),
            velocity: this.decisions.velocityAt(decision),
            probability: this.decisions.probabilityOrNull(decision),
            realized: false,
            processorId: this.decisions.processorIdAt(decision),
            provenanceFlags: 0,
            routeIndex,
            trackId,
        });
    }

    private removePending(index: number): void {
        const last = --this.pendingCount;
        const occurrenceId = this.pendingOccurrenceId[last];
        const noteInstanceId = this.pendingNoteInstanceId[last];
        this.pendingOccurrenceId[last] = undefined;
        this.pendingNoteInstanceId[last] = undefined;
        if (index === last) {
            return;
        }
        this.pendingEventId[index] = this.pendingNumber(this.pendingEventId, last);
        this.pendingBeatTime[index] = this.pendingNumber(this.pendingBeatTime, last);
        this.pendingPitch[index] = this.pendingNumber(this.pendingPitch, last);
        this.pendingVelocity[index] = this.pendingNumber(this.pendingVelocity, last);
        this.pendingChannel[index] = this.pendingNumber(this.pendingChannel, last);
        this.pendingSequence[index] = this.pendingNumber(this.pendingSequence, last);
        this.pendingProbability[index] = this.pendingNumber(this.pendingProbability, last);
        this.pendingHasProbability[index] = this.pendingNumber(this.pendingHasProbability, last);
        this.pendingDurationBeats[index] = this.pendingNumber(this.pendingDurationBeats, last);
        this.pendingFlags[index] = this.pendingNumber(this.pendingFlags, last);
        this.pendingCaptureEpoch[index] = this.pendingNumber(this.pendingCaptureEpoch, last);
        this.pendingRackId[index] = this.pendingText(this.pendingRackId, last);
        this.pendingRouteId[index] = this.pendingText(this.pendingRouteId, last);
        this.pendingTrackId[index] = this.pendingText(this.pendingTrackId, last);
        this.pendingOccurrenceId[index] = occurrenceId;
        this.pendingNoteInstanceId[index] = noteInstanceId;
        this.pendingProcessorId[index] = this.pendingText(this.pendingProcessorId, last);
    }

    private toBeatTime(timeSamples: number): number {
        return this.blockPpqPosition + (timeSamples - this.blockStartSamples) / this.samplesPerBeat;
    }

    private writeEvent(slot: number, event: PreviewPageEvent): void {
        this.page.eventId[slot] = event.eventId;
        this.page.phase[slot] = event.phase;
        this.page.beatTime[slot] = event.beatTime;
        this.page.durationBeats[slot] = event.durationBeats;
        this.page.pitch[slot] = event.pitch;
        this.page.velocity[slot] = event.velocity;
        this.page.probability[slot] = event.probability ?? Number.NaN;
        let flags = event.provenanceFlags;
        if (event.realized) {
            flags |= YEAST_PREVIEW_REALIZED_FLAG;
        }
        this.page.flags[slot] = flags;
        this.page.rackIds[slot] = this.routes.rackIdForRoute(event.routeIndex);
        this.page.routeIds[slot] = this.routes.routeIdForTrack(event.routeIndex, event.trackId);
        this.page.trackIds[slot] = event.trackId;
        this.page.processorId[slot] = event.processorId;
    }
}
