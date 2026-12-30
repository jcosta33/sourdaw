import { YEAST_PREVIEW_CAPACITY } from '../../models/YeastPreviewSnapshot';

import type { MidiEvent, TransportInfo } from '../../models/MidiEvent';

export type PreviewRouteBlockRequest = Readonly<{
    enabled: boolean;
    blockStartSamples: number;
    blockEndSamples: number;
    transport: TransportInfo;
    rackId: string;
    routeId: string;
    trackId: string;
    captureEpoch: number;
    preserveInputTrackIds: boolean;
}>;

export type PreviewRouteAdmission = Readonly<{
    routeIndex: number;
    samplesPerBeat: number;
}>;

export type PreviewRoutePageScope = Readonly<{
    reset: boolean;
    deferredDrops: number;
}>;

export type PreviewRouteHost = Readonly<{
    invalidateRoutePending(rackId: string, routeId: string): void;
    invalidateRouteRetained(rackId: string, routeId: string): void;
}>;

/** Worker-owned route table, capture scope and page reset/drop admission. */
export class PreviewRouteLedger {
    private readonly routeRackId = Array.from({ length: YEAST_PREVIEW_CAPACITY }, () => '');
    private readonly routeId = Array.from({ length: YEAST_PREVIEW_CAPACITY }, () => '');
    private readonly routeTrackId = Array.from({ length: YEAST_PREVIEW_CAPACITY }, () => '');
    private readonly routeCaptureEpoch = new Float64Array(YEAST_PREVIEW_CAPACITY);
    private readonly routeActive = new Uint8Array(YEAST_PREVIEW_CAPACITY);
    private readonly routeLastUsed = new Float64Array(YEAST_PREVIEW_CAPACITY);
    private readonly routeDiscontinuityEpoch = new Float64Array(YEAST_PREVIEW_CAPACITY);
    private readonly routeHasDiscontinuityEpoch = new Uint8Array(YEAST_PREVIEW_CAPACITY);
    private readonly routeProjectionVersion = new Float64Array(YEAST_PREVIEW_CAPACITY);
    private readonly routeDeferredDrops = new Float64Array(YEAST_PREVIEW_CAPACITY);
    private readonly routeResetPending = new Uint8Array(YEAST_PREVIEW_CAPACITY);

    private routeCount = 0;
    private nextRouteUseSequence = 0;
    private activeRouteIndex = -1;
    private scopeRackId = '';
    private scopeRouteId = '';
    private scopeTrackId = '';
    private preserveInputTrackIds = false;

    constructor(private readonly host: PreviewRouteHost) {
        this.routeProjectionVersion.fill(-1);
        this.routeCaptureEpoch.fill(-1);
    }

    get currentRouteIndex(): number {
        return this.activeRouteIndex;
    }

    get currentRackId(): string {
        return this.scopeRackId;
    }

    get currentRouteId(): string {
        return this.scopeRouteId;
    }

    get currentTrackId(): string {
        return this.scopeTrackId;
    }

    beginBlock(request: PreviewRouteBlockRequest): PreviewRouteAdmission {
        this.scopeRackId = request.rackId;
        this.scopeRouteId = request.routeId;
        this.scopeTrackId = request.trackId;
        this.preserveInputTrackIds = request.preserveInputTrackIds;
        this.activeRouteIndex = -1;
        const existingRoute = this.findRoute(request.rackId, request.routeId);

        if (!request.enabled) {
            if (existingRoute !== -1) {
                this.retireRoute(existingRoute);
            }
            return { routeIndex: -1, samplesPerBeat: 0 };
        }

        const samplesPerBeat = (request.transport.sampleRate * 60) / request.transport.bpm;
        let routeIndex = existingRoute;
        if (routeIndex === -1) {
            routeIndex = this.createRoute(request.rackId, request.routeId, request.trackId);
        }
        if (this.rejectsAdmission(request, routeIndex, samplesPerBeat)) {
            this.host.invalidateRoutePending(request.rackId, request.routeId);
            if (routeIndex !== -1) {
                this.routeResetPending[routeIndex] = 1;
            }
            return { routeIndex: -1, samplesPerBeat: 0 };
        }

        this.admitRouteTrack(routeIndex, request);
        this.admitRouteDiscontinuity(routeIndex, request);
        this.activateRoute(routeIndex);
        return { routeIndex, samplesPerBeat };
    }

    consumePageScope(routeIndex: number, projectionVersion: number): PreviewRoutePageScope {
        const reset =
            this.routeProjectionVersion[routeIndex] !== projectionVersion ||
            this.routeResetPending[routeIndex] === 1;
        this.routeResetPending[routeIndex] = 0;
        this.routeProjectionVersion[routeIndex] = projectionVersion;
        const deferredDrops = this.routeDeferredDrops[routeIndex] ?? 0;
        this.routeDeferredDrops[routeIndex] = 0;
        return { reset, deferredDrops };
    }

    releaseRoute(rackId: string, routeId: string, trackId: string, captureEpoch: number): void {
        const routeIndex = this.findRoute(rackId, routeId);
        if (
            routeIndex !== -1 &&
            this.routeTrackId[routeIndex] === trackId &&
            this.routeCaptureEpoch[routeIndex] === captureEpoch
        ) {
            this.retireRoute(routeIndex);
        }
    }

    retireAll(): void {
        for (let index = 0; index < this.routeCount; index++) {
            this.retireRoute(index);
        }
    }

    findRouteForTrack(trackId: string): number {
        if (trackId === this.currentTrackId) {
            return this.activeRouteIndex;
        }
        for (let index = this.routeCount - 1; index >= 0; index--) {
            if (this.routeActive[index] === 1 && this.routeTrackId[index] === trackId) {
                return index;
            }
        }
        return -1;
    }

    rackIdForRoute(routeIndex: number): string {
        if (routeIndex === -1) {
            return this.currentRackId;
        }
        return this.routeRackId[routeIndex] ?? '';
    }

    routeIdForRouteIndex(routeIndex: number): string {
        if (routeIndex === -1) {
            return this.currentRouteId;
        }
        return this.routeId[routeIndex] ?? '';
    }

    routeCaptureEpochFor(routeIndex: number): number {
        if (routeIndex === -1) {
            return -1;
        }
        return this.routeCaptureEpoch[routeIndex] ?? -1;
    }

    currentCaptureEpoch(): number {
        return this.routeCaptureEpochFor(this.activeRouteIndex);
    }

    routeIdForTrack(routeIndex: number, trackId: string): string {
        if (routeIndex !== -1) {
            return this.routeId[routeIndex] ?? '';
        }
        if (trackId === this.currentTrackId) {
            return this.currentRouteId;
        }
        return trackId;
    }

    captureTrackId(eventTrackId: string): string {
        if (this.preserveInputTrackIds) {
            return this.currentTrackId;
        }
        return eventTrackId;
    }

    clipOccurrenceId(eventTrackId: string | undefined): string | undefined {
        if (!this.preserveInputTrackIds) {
            return undefined;
        }
        return eventTrackId ?? this.currentTrackId;
    }

    noteInstanceIdFor(event: MidiEvent): string | undefined {
        if (!this.preserveInputTrackIds) {
            return undefined;
        }
        return event.noteInstanceId;
    }

    deferredDropsFor(routeIndex: number): number {
        if (routeIndex === -1) {
            return 0;
        }
        return this.routeDeferredDrops[routeIndex] ?? 0;
    }

    setDeferredDrops(routeIndex: number, count: number): void {
        if (routeIndex === -1) {
            return;
        }
        this.routeDeferredDrops[routeIndex] = count;
    }

    incrementDeferredDrops(routeIndex: number): void {
        this.routeDeferredDrops[routeIndex] = (this.routeDeferredDrops[routeIndex] ?? 0) + 1;
    }

    private rejectsAdmission(request: PreviewRouteBlockRequest, routeIndex: number, samplesPerBeat: number): boolean {
        return (
            routeIndex === -1 ||
            !Number.isFinite(samplesPerBeat) ||
            samplesPerBeat <= 0 ||
            request.blockEndSamples < request.blockStartSamples
        );
    }

    private admitRouteTrack(routeIndex: number, request: PreviewRouteBlockRequest): void {
        if (
            this.routeTrackId[routeIndex] !== request.trackId ||
            this.routeCaptureEpoch[routeIndex] !== request.captureEpoch
        ) {
            this.host.invalidateRoutePending(request.rackId, request.routeId);
            this.host.invalidateRouteRetained(request.rackId, request.routeId);
            this.resetRouteMetadata(routeIndex);
            this.routeTrackId[routeIndex] = request.trackId;
            this.routeCaptureEpoch[routeIndex] = request.captureEpoch;
        }
    }

    private admitRouteDiscontinuity(routeIndex: number, request: PreviewRouteBlockRequest): void {
        const discontinuityEpoch = request.transport.discontinuityEpoch;
        if (discontinuityEpoch === undefined) {
            return;
        }
        if (
            this.routeHasDiscontinuityEpoch[routeIndex] === 1 &&
            this.routeDiscontinuityEpoch[routeIndex] !== discontinuityEpoch
        ) {
            this.host.invalidateRoutePending(request.rackId, request.routeId);
            this.host.invalidateRouteRetained(request.rackId, request.routeId);
            this.routeResetPending[routeIndex] = 1;
        }
        this.routeDiscontinuityEpoch[routeIndex] = discontinuityEpoch;
        this.routeHasDiscontinuityEpoch[routeIndex] = 1;
    }

    private activateRoute(routeIndex: number): void {
        this.activeRouteIndex = routeIndex;
        this.scopeRackId = this.routeRackId[routeIndex] ?? '';
        this.scopeRouteId = this.routeId[routeIndex] ?? '';
        this.scopeTrackId = this.routeTrackId[routeIndex] ?? '';
        this.routeLastUsed[routeIndex] = this.nextRouteUseSequence++;
    }

    private findRoute(rackId: string, routeId: string): number {
        for (let index = 0; index < this.routeCount; index++) {
            if (
                this.routeActive[index] === 1 &&
                this.routeRackId[index] === rackId &&
                this.routeId[index] === routeId
            ) {
                return index;
            }
        }
        return -1;
    }

    private createRoute(rackId: string, routeId: string, trackId: string): number {
        let index = -1;
        for (let candidate = 0; candidate < this.routeCount; candidate++) {
            if (this.routeActive[candidate] === 0) {
                index = candidate;
                break;
            }
        }
        if (index === -1 && this.routeCount < YEAST_PREVIEW_CAPACITY) {
            index = this.routeCount++;
        }
        if (index === -1) {
            index = this.findOldestRoute();
            if (index === -1) {
                return -1;
            }
            this.retireRoute(index);
        }
        this.routeActive[index] = 1;
        this.routeRackId[index] = rackId;
        this.routeId[index] = routeId;
        this.routeTrackId[index] = trackId;
        this.routeCaptureEpoch[index] = -1;
        this.routeLastUsed[index] = this.nextRouteUseSequence++;
        return index;
    }

    private findOldestRoute(): number {
        let oldestIndex = -1;
        let oldestSequence = Number.POSITIVE_INFINITY;
        for (let index = 0; index < this.routeCount; index++) {
            if (this.routeActive[index] !== 1) {
                continue;
            }
            const lastUsed = this.routeLastUsed[index] ?? 0;
            if (lastUsed < oldestSequence) {
                oldestIndex = index;
                oldestSequence = lastUsed;
            }
        }
        return oldestIndex;
    }

    private retireRoute(index: number): void {
        if (this.routeActive[index] === 0) {
            return;
        }
        const rackId = this.routeRackId[index] ?? '';
        const routeId = this.routeId[index] ?? '';
        this.host.invalidateRoutePending(rackId, routeId);
        this.host.invalidateRouteRetained(rackId, routeId);
        this.resetRouteMetadata(index);
        this.routeActive[index] = 0;
        this.routeRackId[index] = '';
        this.routeId[index] = '';
        this.routeTrackId[index] = '';
        this.routeCaptureEpoch[index] = -1;
        this.routeLastUsed[index] = 0;
        this.routeResetPending[index] = 0;
    }

    private resetRouteMetadata(index: number): void {
        this.routeDiscontinuityEpoch[index] = 0;
        this.routeHasDiscontinuityEpoch[index] = 0;
        this.routeProjectionVersion[index] = -1;
        this.routeDeferredDrops[index] = 0;
    }
}
