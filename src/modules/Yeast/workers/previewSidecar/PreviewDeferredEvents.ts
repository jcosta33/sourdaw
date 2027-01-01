import { YEAST_PREVIEW_CAPACITY } from '../../models/YeastPreviewSnapshot';

import type { MidiEvent } from '../../models/MidiEvent';
import type { PreviewRouteLedger } from './PreviewRouteLedger';

/** Queued deferred-preview markers and the local runtime generation that authorizes them. */
export class PreviewDeferredEvents {
    private readonly queuedPreviewEvent: Array<MidiEvent | undefined> = Array.from(
        { length: YEAST_PREVIEW_CAPACITY },
        () => undefined
    );
    private readonly queuedPreviewRackId = Array.from({ length: YEAST_PREVIEW_CAPACITY }, () => '');
    private readonly queuedPreviewRouteId = Array.from({ length: YEAST_PREVIEW_CAPACITY }, () => '');
    private readonly queuedPreviewTrackId = Array.from({ length: YEAST_PREVIEW_CAPACITY }, () => '');
    private readonly queuedPreviewCaptureEpoch = new Float64Array(YEAST_PREVIEW_CAPACITY);
    private readonly queuedPreviewRuntimeGeneration = new Float64Array(YEAST_PREVIEW_CAPACITY);

    private queuedPreviewCount = 0;
    // A Sidecar instance cannot outlive its Worker, and global resets advance
    // this local generation so queued markers cannot cross a reset within that
    // Worker runtime either.
    private runtimeGeneration = 1;

    constructor(private readonly routes: PreviewRouteLedger) {}

    queueIfDeferred(event: MidiEvent, trackId: string, blockEndSamples: number): boolean {
        const isNote = event.kind.type === 'noteOn' || event.kind.type === 'noteOff';
        const isDeferredNote = isNote && event.timeSamples >= blockEndSamples;
        if (!isDeferredNote) {
            return true;
        }
        if (this.queuedPreviewCount === YEAST_PREVIEW_CAPACITY) {
            return false;
        }
        const routeIndex = this.routes.findRouteForTrack(trackId);
        const slot = this.queuedPreviewCount++;
        // The event reference preserves the occurrence independently of the capture scope.
        this.queuedPreviewEvent[slot] = event;
        this.queuedPreviewRackId[slot] = this.routes.rackIdForRoute(routeIndex);
        this.queuedPreviewRouteId[slot] = this.routes.routeIdForTrack(routeIndex, trackId);
        this.queuedPreviewTrackId[slot] = trackId;
        this.queuedPreviewCaptureEpoch[slot] = this.routes.routeCaptureEpochFor(routeIndex);
        this.queuedPreviewRuntimeGeneration[slot] = this.runtimeGeneration;
        return true;
    }

    consumeMatching(event: MidiEvent, trackId: string): boolean {
        const routeIndex = this.routes.findRouteForTrack(trackId);
        const rackId = this.routes.rackIdForRoute(routeIndex);
        const routeId = this.routes.routeIdForTrack(routeIndex, trackId);
        const captureEpoch = this.routes.routeCaptureEpochFor(routeIndex);
        let index = 0;
        while (index < this.queuedPreviewCount) {
            if (this.queuedPreviewEvent[index] !== event) {
                index += 1;
                continue;
            }
            if (
                this.queuedPreviewRackId[index] === rackId &&
                this.queuedPreviewRouteId[index] === routeId &&
                this.queuedPreviewTrackId[index] === trackId &&
                this.queuedPreviewCaptureEpoch[index] === captureEpoch &&
                this.queuedPreviewRuntimeGeneration[index] === this.runtimeGeneration
            ) {
                this.removeQueuedPreview(index);
                return true;
            }
            // The same scheduled event object survived a route/runtime reset.
            // Its old marker is no longer authoritative; reclaim the slot so the
            // event can be captured under the current scope.
            this.removeQueuedPreview(index);
        }
        return false;
    }

    invalidateRoute(rackId: string, routeId: string): void {
        let index = 0;
        while (index < this.queuedPreviewCount) {
            if (this.queuedPreviewRackId[index] === rackId && this.queuedPreviewRouteId[index] === routeId) {
                this.removeQueuedPreview(index);
            } else {
                index += 1;
            }
        }
    }

    clearAndAdvanceGeneration(): void {
        this.clearQueuedPreview();
        if (Number.isSafeInteger(this.runtimeGeneration) && this.runtimeGeneration < Number.MAX_SAFE_INTEGER) {
            this.runtimeGeneration += 1;
        } else {
            this.runtimeGeneration = 1;
        }
    }

    private clearQueuedPreview(): void {
        for (let index = 0; index < this.queuedPreviewCount; index++) {
            this.queuedPreviewEvent[index] = undefined;
            this.queuedPreviewRackId[index] = '';
            this.queuedPreviewRouteId[index] = '';
            this.queuedPreviewTrackId[index] = '';
            this.queuedPreviewCaptureEpoch[index] = 0;
            this.queuedPreviewRuntimeGeneration[index] = 0;
        }
        this.queuedPreviewCount = 0;
    }

    private removeQueuedPreview(index: number): void {
        const last = --this.queuedPreviewCount;
        if (index !== last) {
            this.queuedPreviewEvent[index] = this.queuedPreviewEvent[last];
            this.queuedPreviewRackId[index] = this.queuedPreviewRackId[last] ?? '';
            this.queuedPreviewRouteId[index] = this.queuedPreviewRouteId[last] ?? '';
            this.queuedPreviewTrackId[index] = this.queuedPreviewTrackId[last] ?? '';
            this.queuedPreviewCaptureEpoch[index] = this.queuedPreviewCaptureEpoch[last] ?? 0;
            this.queuedPreviewRuntimeGeneration[index] = this.queuedPreviewRuntimeGeneration[last] ?? 0;
        }
        this.queuedPreviewEvent[last] = undefined;
        this.queuedPreviewRackId[last] = '';
        this.queuedPreviewRouteId[last] = '';
        this.queuedPreviewTrackId[last] = '';
        this.queuedPreviewCaptureEpoch[last] = 0;
        this.queuedPreviewRuntimeGeneration[last] = 0;
    }
}
