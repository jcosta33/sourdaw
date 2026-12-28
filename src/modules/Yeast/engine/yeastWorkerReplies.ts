import {
    YEAST_PREVIEW_BYPASSED_FLAG,
    YEAST_PREVIEW_CAPACITY,
    YEAST_PREVIEW_CLOSED_PHASE,
    type YeastPreviewBlock,
    type YeastPreviewEvent,
    YEAST_PREVIEW_FAILED_FLAG,
    YEAST_PREVIEW_OPEN_PHASE,
    type YeastPreviewPackedPage,
    type YeastPreviewProcessorProvenance,
    YEAST_PREVIEW_REALIZED_FLAG,
    YEAST_PREVIEW_VALID_FLAGS,
} from '../models/YeastPreviewSnapshot';
import {
    YEAST_MIDI_EVENT_KIND,
    YEAST_WORKER_MESSAGE_TYPE,
    YEAST_WORKER_PROTOCOL_VERSION,
} from '../models/YeastWorkerProtocol';

import type { MidiEvent } from '../models/MidiEvent';

export type YeastCommandAck = {
    accepted: boolean;
    error?: string;
};

type YeastAllNotesOffAck = {
    completed: boolean;
    events: MidiEvent[];
    error?: string;
};

export type YeastWorkerReply =
    | { type: typeof YEAST_WORKER_MESSAGE_TYPE.ready }
    | {
          type: typeof YEAST_WORKER_MESSAGE_TYPE.processed;
          requestId: number;
          events: MidiEvent[];
      }
    | {
          type: typeof YEAST_WORKER_MESSAGE_TYPE.previewPage;
          requestId: number;
          captureEpoch: number;
          page: YeastPreviewPackedPage;
      }
    | {
          type: typeof YEAST_WORKER_MESSAGE_TYPE.processedError;
          requestId: number;
          error: string;
      }
    | {
          type: typeof YEAST_WORKER_MESSAGE_TYPE.commandAck;
          commandId: number;
          ack: YeastCommandAck;
      }
    | {
          type: typeof YEAST_WORKER_MESSAGE_TYPE.allNotesOffAck;
          panicId: number;
          ack: YeastAllNotesOffAck;
      }
    | {
          type: typeof YEAST_WORKER_MESSAGE_TYPE.projectionAck;
          projectionId: number;
          events: MidiEvent[];
      }
    | {
          type: typeof YEAST_WORKER_MESSAGE_TYPE.projectionError;
          projectionId: number;
          error: string;
      };

type ReadyReply = Extract<YeastWorkerReply, { type: typeof YEAST_WORKER_MESSAGE_TYPE.ready }>;
type ProcessedReply = Extract<YeastWorkerReply, { type: typeof YEAST_WORKER_MESSAGE_TYPE.processed }>;
type PreviewPageReply = Extract<YeastWorkerReply, { type: typeof YEAST_WORKER_MESSAGE_TYPE.previewPage }>;
type ProcessedErrorReply = Extract<YeastWorkerReply, { type: typeof YEAST_WORKER_MESSAGE_TYPE.processedError }>;
type CommandAckReply = Extract<YeastWorkerReply, { type: typeof YEAST_WORKER_MESSAGE_TYPE.commandAck }>;
type AllNotesOffAckReply = Extract<YeastWorkerReply, { type: typeof YEAST_WORKER_MESSAGE_TYPE.allNotesOffAck }>;
type ProjectionAckReply = Extract<YeastWorkerReply, { type: typeof YEAST_WORKER_MESSAGE_TYPE.projectionAck }>;
type ProjectionErrorReply = Extract<YeastWorkerReply, { type: typeof YEAST_WORKER_MESSAGE_TYPE.projectionError }>;

export const INVALID_COMMAND_ACK_ERROR = 'Invalid YeastWorker command acknowledgement';
export const INVALID_ALL_NOTES_OFF_ACK_ERROR = 'Invalid YeastWorker allNotesOff acknowledgement';
export const INVALID_PROJECTION_ACK_ERROR = 'Invalid YeastWorker projection acknowledgement';

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false;
    }
    const prototype = Reflect.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function isCommandId(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isReadyMessage(value: unknown): boolean {
    return (
        isPlainObject(value) &&
        value.type === YEAST_WORKER_MESSAGE_TYPE.ready &&
        value.protocolVersion === YEAST_WORKER_PROTOCOL_VERSION
    );
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function isMidiChannel(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 15;
}

function isMidiNote(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 127;
}

function isMidiController(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 127;
}

function isTrackId(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function isOptionalTrackId(value: unknown): boolean {
    return value === undefined || isTrackId(value);
}

function isOptionalNonNegative(value: unknown): boolean {
    if (value === undefined) {
        return true;
    }
    return isFiniteNumber(value) && value >= 0;
}

function isOptionalString(value: unknown): boolean {
    return value === undefined || typeof value === 'string';
}

function isOptionalFinite(value: unknown): boolean {
    return value === undefined || isFiniteNumber(value);
}

function hasValidMidiEventFields(value: Record<string, unknown>): boolean {
    return (
        isOptionalTrackId(value.trackId) &&
        isOptionalNonNegative(value.durationSamples) &&
        isOptionalNonNegative(value.durationPpq) &&
        isOptionalString(value.sourceEventId) &&
        isOptionalString(value.noteInstanceId) &&
        isOptionalFinite(value.timePpq) &&
        isOptionalFinite(value.tempoBpm)
    );
}

function isChannelValueKind(kind: Record<string, unknown>): boolean {
    return (
        (kind.type === YEAST_MIDI_EVENT_KIND.pitchBend || kind.type === YEAST_MIDI_EVENT_KIND.channelPressure) &&
        isMidiChannel(kind.channel) &&
        isFiniteNumber(kind.value)
    );
}

function hasValidMidiEventKind(kind: Record<string, unknown>): boolean {
    if (kind.type === YEAST_MIDI_EVENT_KIND.noteOn) {
        return isMidiChannel(kind.channel) && isMidiNote(kind.note) && isFiniteNumber(kind.velocity);
    }
    if (kind.type === YEAST_MIDI_EVENT_KIND.noteOff) {
        return isMidiChannel(kind.channel) && isMidiNote(kind.note);
    }
    if (kind.type === YEAST_MIDI_EVENT_KIND.cc) {
        return isMidiChannel(kind.channel) && isMidiController(kind.cc) && isFiniteNumber(kind.value);
    }
    if (kind.type === YEAST_MIDI_EVENT_KIND.pitchBend || kind.type === YEAST_MIDI_EVENT_KIND.channelPressure) {
        return isChannelValueKind(kind);
    }
    return false;
}

function isMidiEvent(value: unknown): value is MidiEvent {
    if (!isPlainObject(value)) {
        return false;
    }
    if (!isFiniteNumber(value.timeSamples) || !isPlainObject(value.kind)) {
        return false;
    }
    const kind = value.kind;
    return hasValidMidiEventFields(value) && hasValidMidiEventKind(kind);
}

function isNoteOffEvent(value: unknown): value is MidiEvent {
    return isMidiEvent(value) && value.kind.type === YEAST_MIDI_EVENT_KIND.noteOff && isTrackId(value.trackId);
}

function parseAcknowledgedNoteOffs(value: Record<string, unknown>, required: boolean): MidiEvent[] | undefined {
    const events = value.events;
    if (events === undefined) {
        if (required) {
            return undefined;
        }
        return [];
    }
    if (!Array.isArray(events) || !events.every(isNoteOffEvent)) {
        return undefined;
    }
    return events;
}

function parseProcessedMessage(value: Record<string, unknown>): ProcessedReply | undefined {
    if (value.type !== YEAST_WORKER_MESSAGE_TYPE.processed || !isCommandId(value.requestId)) {
        return undefined;
    }
    const events = value.events;
    if (!Array.isArray(events) || !events.every(isMidiEvent)) {
        return undefined;
    }
    return { type: YEAST_WORKER_MESSAGE_TYPE.processed, requestId: value.requestId, events };
}

function isPreviewSlotCount(value: unknown): boolean {
    return isCommandId(value) && value <= YEAST_PREVIEW_CAPACITY;
}

function isPreviewDroppedEvents(value: unknown): boolean {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function hasPackedPreviewHeader(value: Record<string, unknown>): boolean {
    return (
        isTrackId(value.rackId) &&
        isTrackId(value.routeId) &&
        isTrackId(value.trackId) &&
        isCommandId(value.projectionVersion) &&
        typeof value.reset === 'boolean' &&
        isPreviewSlotCount(value.count) &&
        isPreviewSlotCount(value.provenanceCount) &&
        isPreviewDroppedEvents(value.droppedEvents)
    );
}

function hasPackedPreviewFloat64(value: unknown): boolean {
    return value instanceof Float64Array && value.length === YEAST_PREVIEW_CAPACITY;
}

function hasPackedPreviewUint8(value: unknown): boolean {
    return value instanceof Uint8Array && value.length === YEAST_PREVIEW_CAPACITY;
}

function hasPackedPreviewUint16(value: unknown): boolean {
    return value instanceof Uint16Array && value.length === YEAST_PREVIEW_CAPACITY;
}

function hasPackedPreviewStringArray(value: unknown): boolean {
    return Array.isArray(value) && value.length === YEAST_PREVIEW_CAPACITY;
}

function hasPackedPreviewEventBuffers(value: Record<string, unknown>): boolean {
    return (
        hasPackedPreviewFloat64(value.eventId) &&
        hasPackedPreviewUint8(value.phase) &&
        hasPackedPreviewFloat64(value.beatTime) &&
        hasPackedPreviewFloat64(value.durationBeats) &&
        hasPackedPreviewUint8(value.pitch) &&
        hasPackedPreviewFloat64(value.velocity) &&
        hasPackedPreviewFloat64(value.probability) &&
        hasPackedPreviewUint8(value.flags)
    );
}

function hasPackedPreviewTrackArrays(value: Record<string, unknown>): boolean {
    return (
        hasPackedPreviewStringArray(value.rackIds) &&
        hasPackedPreviewStringArray(value.routeIds) &&
        hasPackedPreviewStringArray(value.trackIds) &&
        hasPackedPreviewStringArray(value.processorId)
    );
}

function hasPackedPreviewProvenanceBuffers(value: Record<string, unknown>): boolean {
    return (
        hasPackedPreviewUint16(value.provenanceEventCount) &&
        hasPackedPreviewUint8(value.provenanceFlags) &&
        hasPackedPreviewStringArray(value.provenanceProcessorId)
    );
}

function hasPackedPreviewBuffers(value: Record<string, unknown>): boolean {
    return (
        hasPackedPreviewEventBuffers(value) &&
        hasPackedPreviewTrackArrays(value) &&
        hasPackedPreviewProvenanceBuffers(value)
    );
}

function isPackedPreviewPage(value: unknown): value is YeastPreviewPackedPage {
    if (!isPlainObject(value)) {
        return false;
    }
    return hasPackedPreviewHeader(value) && hasPackedPreviewBuffers(value);
}

function parsePreviewPageMessage(value: Record<string, unknown>): PreviewPageReply | undefined {
    if (
        value.type !== YEAST_WORKER_MESSAGE_TYPE.previewPage ||
        !isCommandId(value.requestId) ||
        !isCommandId(value.captureEpoch) ||
        !isPackedPreviewPage(value.page)
    ) {
        return undefined;
    }
    return {
        type: YEAST_WORKER_MESSAGE_TYPE.previewPage,
        requestId: value.requestId,
        captureEpoch: value.captureEpoch,
        page: value.page,
    };
}

type PreviewRecordFields = {
    eventId: number;
    phase: number;
    beatTime: number;
    durationBeats: number;
    pitch: number;
    velocity: number;
    packedProbability: number;
    flags: number;
    rackId: string;
    routeId: string;
    trackId: string;
    processorId: string | undefined;
};

function readPreviewRecord(page: YeastPreviewPackedPage, index: number): PreviewRecordFields {
    return {
        eventId: page.eventId[index] ?? Number.NaN,
        phase: page.phase[index] ?? -1,
        beatTime: page.beatTime[index] ?? Number.NaN,
        durationBeats: page.durationBeats[index] ?? Number.NaN,
        pitch: page.pitch[index] ?? 255,
        velocity: page.velocity[index] ?? Number.NaN,
        packedProbability: page.probability[index] ?? Number.POSITIVE_INFINITY,
        flags: page.flags[index] ?? 0xff,
        rackId: page.rackIds[index] ?? '',
        routeId: page.routeIds[index] ?? '',
        trackId: page.trackIds[index] ?? '',
        processorId: page.processorId[index],
    };
}

function isPreviewEventId(value: number): boolean {
    return Number.isSafeInteger(value) && value >= 0;
}

function isPreviewPhase(value: number): boolean {
    return value === YEAST_PREVIEW_OPEN_PHASE || value === YEAST_PREVIEW_CLOSED_PHASE;
}

function isValidPreviewProbability(value: number): boolean {
    if (Number.isNaN(value)) {
        return true;
    }
    return Number.isFinite(value) && value >= 0 && value <= 1;
}

function hasValidPreviewFlags(flags: number): boolean {
    return (flags & ~YEAST_PREVIEW_VALID_FLAGS) === 0;
}

function isValidPreviewRecordNumbers(fields: PreviewRecordFields): boolean {
    return (
        isPreviewEventId(fields.eventId) &&
        isPreviewPhase(fields.phase) &&
        Number.isFinite(fields.beatTime) &&
        Number.isFinite(fields.durationBeats) &&
        fields.durationBeats >= 0 &&
        fields.pitch <= 127 &&
        Number.isFinite(fields.velocity) &&
        isValidPreviewProbability(fields.packedProbability) &&
        hasValidPreviewFlags(fields.flags)
    );
}

function hasValidPreviewRecordIds(fields: PreviewRecordFields): boolean {
    return isTrackId(fields.rackId) && isTrackId(fields.routeId) && isTrackId(fields.trackId);
}

function decodePreviewRecord(page: YeastPreviewPackedPage, index: number): YeastPreviewEvent | undefined {
    const fields = readPreviewRecord(page, index);
    if (!isValidPreviewRecordNumbers(fields) || !hasValidPreviewRecordIds(fields)) {
        return undefined;
    }
    const rawProcessorId = fields.processorId;
    if (typeof rawProcessorId !== 'string') {
        return undefined;
    }
    const phase = fields.phase === YEAST_PREVIEW_OPEN_PHASE ? 'open' : 'closed';
    const probability = Number.isNaN(fields.packedProbability) ? null : fields.packedProbability;
    const processorId = rawProcessorId.length === 0 ? null : rawProcessorId;
    return {
        eventId: fields.eventId,
        rackId: fields.rackId,
        routeId: fields.routeId,
        trackId: fields.trackId,
        projectionVersion: page.projectionVersion,
        phase,
        beatTime: fields.beatTime,
        durationBeats: fields.durationBeats,
        pitch: fields.pitch,
        velocity: fields.velocity,
        probability,
        realized: (fields.flags & YEAST_PREVIEW_REALIZED_FLAG) !== 0,
        processorId,
        bypassed: (fields.flags & YEAST_PREVIEW_BYPASSED_FLAG) !== 0,
        failed: (fields.flags & YEAST_PREVIEW_FAILED_FLAG) !== 0,
    };
}

function decodePreviewProvenance(page: YeastPreviewPackedPage): YeastPreviewProcessorProvenance[] | undefined {
    const provenance: YeastPreviewProcessorProvenance[] = [];
    for (let index = 0; index < page.provenanceCount; index++) {
        const processorId = page.provenanceProcessorId[index];
        const flags = page.provenanceFlags[index] ?? 0xff;
        if (
            typeof processorId !== 'string' ||
            processorId.length === 0 ||
            (flags & ~(YEAST_PREVIEW_BYPASSED_FLAG | YEAST_PREVIEW_FAILED_FLAG)) !== 0
        ) {
            return undefined;
        }
        provenance.push({
            processorId,
            bypassed: (flags & YEAST_PREVIEW_BYPASSED_FLAG) !== 0,
            failed: (flags & YEAST_PREVIEW_FAILED_FLAG) !== 0,
            eventCount: page.provenanceEventCount[index] ?? 0,
        });
    }
    return provenance;
}

export function decodeYeastPreviewPage(
    page: YeastPreviewPackedPage,
    extraDroppedEvents: number,
    captureEpoch: number
): YeastPreviewBlock | undefined {
    const records: YeastPreviewEvent[] = [];
    for (let index = 0; index < page.count; index++) {
        const record = decodePreviewRecord(page, index);
        if (!record) {
            return undefined;
        }
        records.push(record);
    }
    const provenance = decodePreviewProvenance(page);
    if (!provenance) {
        return undefined;
    }
    return {
        rackId: page.rackId,
        routeId: page.routeId,
        trackId: page.trackId,
        captureEpoch,
        projectionVersion: page.projectionVersion,
        reset: page.reset,
        records,
        provenance,
        droppedEvents: Math.min(Number.MAX_SAFE_INTEGER, page.droppedEvents + extraDroppedEvents),
    };
}

function parseProcessedError(value: Record<string, unknown>): ProcessedErrorReply | undefined {
    if (
        value.type !== YEAST_WORKER_MESSAGE_TYPE.processedError ||
        !isCommandId(value.requestId) ||
        typeof value.error !== 'string'
    ) {
        return undefined;
    }
    return { type: YEAST_WORKER_MESSAGE_TYPE.processedError, requestId: value.requestId, error: value.error };
}

function parseProjectionAck(value: Record<string, unknown>): ProjectionAckReply | undefined {
    if (value.type !== YEAST_WORKER_MESSAGE_TYPE.projectionAck || !isCommandId(value.projectionId)) {
        return undefined;
    }
    const events = parseAcknowledgedNoteOffs(value, true);
    if (!events) {
        return undefined;
    }
    return { type: YEAST_WORKER_MESSAGE_TYPE.projectionAck, projectionId: value.projectionId, events };
}

function parseCommandAckResult(value: Record<string, unknown>): YeastCommandAck {
    const invalidAck: YeastCommandAck = { accepted: false, error: INVALID_COMMAND_ACK_ERROR };
    if (typeof value.accepted !== 'boolean') {
        return invalidAck;
    }
    const error = value.error;
    if (value.accepted) {
        if (error === undefined) {
            return { accepted: true };
        }
        return invalidAck;
    }
    if (error !== undefined && typeof error !== 'string') {
        return invalidAck;
    }
    if (typeof error !== 'string') {
        return { accepted: false };
    }
    return { accepted: false, error };
}

function parseCommandAck(value: Record<string, unknown>): CommandAckReply | undefined {
    if (value.type !== YEAST_WORKER_MESSAGE_TYPE.commandAck || !isCommandId(value.commandId)) {
        return undefined;
    }
    return {
        type: YEAST_WORKER_MESSAGE_TYPE.commandAck,
        commandId: value.commandId,
        ack: parseCommandAckResult(value),
    };
}

function buildAllNotesOffAck(
    value: Record<string, unknown>,
    panicId: number,
    completed: boolean
): AllNotesOffAckReply | undefined {
    const error = value.error;
    if (error !== undefined && typeof error !== 'string') {
        return undefined;
    }
    if (completed && error !== undefined) {
        return undefined;
    }
    const events = parseAcknowledgedNoteOffs(value, completed);
    if (!events) {
        return undefined;
    }
    if (typeof error !== 'string') {
        return {
            type: YEAST_WORKER_MESSAGE_TYPE.allNotesOffAck,
            panicId,
            ack: { completed, events },
        };
    }
    return {
        type: YEAST_WORKER_MESSAGE_TYPE.allNotesOffAck,
        panicId,
        ack: { completed, events, error },
    };
}

function parseAllNotesOffAck(value: Record<string, unknown>): AllNotesOffAckReply | undefined {
    if (value.type !== YEAST_WORKER_MESSAGE_TYPE.allNotesOffAck || !isCommandId(value.panicId)) {
        return undefined;
    }
    if (typeof value.completed !== 'boolean') {
        return undefined;
    }
    return buildAllNotesOffAck(value, value.panicId, value.completed);
}

function parseProjectionError(value: Record<string, unknown>): ProjectionErrorReply | undefined {
    if (value.type !== YEAST_WORKER_MESSAGE_TYPE.projectionError || !isCommandId(value.projectionId)) {
        return undefined;
    }
    let error = INVALID_PROJECTION_ACK_ERROR;
    if (typeof value.error === 'string') {
        error = value.error;
    }
    return { type: YEAST_WORKER_MESSAGE_TYPE.projectionError, projectionId: value.projectionId, error };
}

function parseTypedReply(value: Record<string, unknown>): YeastWorkerReply | undefined {
    switch (value.type) {
        case YEAST_WORKER_MESSAGE_TYPE.processed:
            return parseProcessedMessage(value);
        case YEAST_WORKER_MESSAGE_TYPE.previewPage:
            return parsePreviewPageMessage(value);
        case YEAST_WORKER_MESSAGE_TYPE.processedError:
            return parseProcessedError(value);
        case YEAST_WORKER_MESSAGE_TYPE.commandAck:
            return parseCommandAck(value);
        case YEAST_WORKER_MESSAGE_TYPE.allNotesOffAck:
            return parseAllNotesOffAck(value);
        case YEAST_WORKER_MESSAGE_TYPE.projectionAck:
            return parseProjectionAck(value);
        case YEAST_WORKER_MESSAGE_TYPE.projectionError:
            return parseProjectionError(value);
        default:
            return undefined;
    }
}

export function parseYeastWorkerReply(value: unknown): YeastWorkerReply | undefined {
    if (!isPlainObject(value)) {
        return undefined;
    }
    if (isReadyMessage(value)) {
        const ready: ReadyReply = { type: YEAST_WORKER_MESSAGE_TYPE.ready };
        return ready;
    }
    return parseTypedReply(value);
}
