import { YEAST_PREVIEW_BYPASSED_FLAG, YEAST_PREVIEW_FAILED_FLAG } from '../models/YeastPreviewSnapshot';

import { PreviewCaptureBuffer } from './previewSidecar/PreviewCaptureBuffer';
import { PreviewDecisionLedger } from './previewSidecar/PreviewDecisionLedger';
import { PreviewDeferredEvents } from './previewSidecar/PreviewDeferredEvents';
import { PreviewRouteLedger } from './previewSidecar/PreviewRouteLedger';

import type { MidiEvent, TransportInfo } from '../models/MidiEvent';
import type { YeastPreviewPackedPage } from '../models/YeastPreviewSnapshot';

export type YeastPreviewDecisionLineage = number;

export type YeastPreviewDecisionSink = Pick<
    YeastPreviewSidecar,
    | 'recordDecision'
    | 'transferDecisionLineage'
    | 'retainDecisionLineage'
    | 'restoreDecisionLineage'
    | 'releaseDecisionLineage'
>;

const DEFAULT_PREVIEW_BLOCK_OPTIONS = { preserveInputTrackIds: false };

/** Worker-owned, fixed-capacity capture of the terminal rack stream. */
export class YeastPreviewSidecar {
    private readonly routes: PreviewRouteLedger;
    private readonly decisions: PreviewDecisionLedger;
    private readonly capture: PreviewCaptureBuffer;
    private readonly deferred: PreviewDeferredEvents;

    constructor() {
        this.routes = new PreviewRouteLedger({
            invalidateRoutePending: (rackId, routeId) => this.capture.invalidateRoute(rackId, routeId),
            invalidateRouteRetained: (rackId, routeId) => this.decisions.invalidateRouteRetained(rackId, routeId),
        });
        this.deferred = new PreviewDeferredEvents(this.routes);
        this.decisions = new PreviewDecisionLedger(this.routes, {
            isCaptureRequested: () => this.capture.isCaptureRequested(),
            recordDrop: () => this.capture.recordDrop(),
            readPageDroppedEvents: () => this.capture.pageDroppedEvents(),
            writePageDroppedEvents: (count) => this.capture.setPageDroppedEvents(count),
            readRouteDeferredDrops: (routeIndex) => this.routes.deferredDropsFor(routeIndex),
            writeRouteDeferredDrops: (routeIndex, count) => this.routes.setDeferredDrops(routeIndex, count),
        });
        this.capture = new PreviewCaptureBuffer(this.routes, this.decisions, this.deferred);
    }

    beginBlock(
        enabled: boolean,
        blockStartSamples: number,
        blockEndSamples: number,
        transport: TransportInfo,
        rackId: string,
        routeId: string,
        trackId: string,
        captureEpoch: number,
        projectionVersion: number,
        options: Readonly<{ preserveInputTrackIds: boolean }> = DEFAULT_PREVIEW_BLOCK_OPTIONS
    ): void {
        this.capture.beginBlockReset();
        this.decisions.beginBlockReset();
        const admission = this.routes.beginBlock({
            enabled,
            blockStartSamples,
            blockEndSamples,
            transport,
            rackId,
            routeId,
            trackId,
            captureEpoch,
            preserveInputTrackIds: options.preserveInputTrackIds,
        });
        if (admission.routeIndex === -1) {
            return;
        }
        this.capture.beginBlockClock(
            blockStartSamples,
            blockEndSamples,
            transport.ppqPosition,
            admission.samplesPerBeat
        );
        this.capture.requestCapture();
        if (this.capture.isPageBusy()) {
            return;
        }
        const pageScope = this.routes.consumePageScope(admission.routeIndex, projectionVersion);
        this.capture.beginPage({
            rackId: this.routes.currentRackId,
            routeId: this.routes.currentRouteId,
            trackId: this.routes.currentTrackId,
            projectionVersion,
            reset: pageScope.reset,
            deferredDrops: pageScope.deferredDrops,
        });
    }

    invalidatePending(): void {
        this.capture.clearPending();
        this.deferred.clearAndAdvanceGeneration();
        this.decisions.clearRetained();
    }

    resetAll(): void {
        this.invalidatePending();
        this.routes.retireAll();
    }

    releaseRoute(rackId: string, routeId: string, trackId: string, captureEpoch: number): void {
        this.routes.releaseRoute(rackId, routeId, trackId, captureEpoch);
    }

    invalidateProcessorPending(_processorId: string): void {
        this.invalidatePending();
    }

    beginProcessorEvents(): void {
        this.capture.beginProcessorEvents();
    }

    beginProcessorTransformation(): void {
        this.decisions.beginProcessorTransformation();
    }

    transferDecisionLineage(source: MidiEvent, target: MidiEvent): void {
        this.decisions.transferDecisionLineage(source, target);
    }

    retainDecisionLineage(source: MidiEvent, references = 1): YeastPreviewDecisionLineage | undefined {
        return this.decisions.retainDecisionLineage(source, references);
    }

    restoreDecisionLineage(lineage: YeastPreviewDecisionLineage, target: MidiEvent, durationSamples?: number): void {
        this.decisions.restoreDecisionLineage(lineage, target, durationSamples);
    }

    releaseDecisionLineage(lineage: YeastPreviewDecisionLineage, references = 1): void {
        this.decisions.releaseDecisionLineage(lineage, references);
    }

    finishProcessorTransformation(output: readonly MidiEvent[]): void {
        this.decisions.finishProcessorTransformation(output);
    }

    cancelProcessorTransformation(): void {
        this.decisions.cancelProcessorTransformation();
    }

    recordProcessorEvent(event: MidiEvent, processorId: string, bypassed: boolean, failed: boolean): void {
        const provenanceFlags = (bypassed ? YEAST_PREVIEW_BYPASSED_FLAG : 0) | (failed ? YEAST_PREVIEW_FAILED_FLAG : 0);
        this.capture.recordProcessorEvent(event, processorId, provenanceFlags);
    }

    recordProcessorEvents(events: readonly MidiEvent[], processorId: string, bypassed: boolean, failed: boolean): void {
        const provenanceFlags = (bypassed ? YEAST_PREVIEW_BYPASSED_FLAG : 0) | (failed ? YEAST_PREVIEW_FAILED_FLAG : 0);
        this.capture.recordProcessorEvents(events, processorId, provenanceFlags);
    }

    recordProcessorProvenance(processorId: string, bypassed: boolean, failed: boolean, eventCount: number): void {
        const provenanceFlags = (bypassed ? YEAST_PREVIEW_BYPASSED_FLAG : 0) | (failed ? YEAST_PREVIEW_FAILED_FLAG : 0);
        this.capture.recordProcessorProvenance(processorId, provenanceFlags, eventCount);
    }

    recordTerminalEvents(events: readonly MidiEvent[], fallbackTrackId: string): void {
        this.capture.recordTerminalEvents(events, fallbackTrackId);
    }

    recordDecision(
        timeSamples: number,
        durationSamples: number,
        pitch: number,
        velocity: number,
        probability: number | null,
        realized: boolean,
        processorId: string,
        trackId = this.routes.currentTrackId,
        event?: MidiEvent
    ): void {
        this.decisions.recordDecision({
            timeSamples,
            durationSamples,
            pitch,
            velocity,
            probability,
            realized,
            processorId,
            trackId,
            event,
        });
    }

    takePage(): YeastPreviewPackedPage | undefined {
        return this.capture.takePage();
    }

    releasePage(page: YeastPreviewPackedPage): void {
        this.capture.releasePage(page);
    }
}
