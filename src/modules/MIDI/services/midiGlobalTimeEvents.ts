import { type SplitEventRow, type SplitSourceEventsCommand } from './splitSourceMidiEvents';

import type {
    IdentityCursor,
    MidiGeneratedNoteIdentityRequest,
    TransformEventArrayInput,
    TransformEventMapInput,
    TransformedEventArray,
    TransformedEventMap,
} from './midiGlobalTimeStateTypes';

function transformEventArray<TRow>({
    events,
    windowStartMedia,
    beatDelta,
    readBeat,
    withBeat,
}: TransformEventArrayInput<TRow>): TransformedEventArray<TRow> {
    let hasChanges = false;
    const nextEvents: TRow[] = [];

    for (const event of events) {
        const currentBeat = readBeat(event);
        if (currentBeat < windowStartMedia) {
            nextEvents.push(event);
            continue;
        }

        const shiftedBeat = currentBeat + beatDelta;
        if (!Number.isFinite(shiftedBeat)) {
            return { status: 'rejected' };
        }
        if (shiftedBeat === currentBeat) {
            nextEvents.push(event);
            continue;
        }

        hasChanges = true;
        nextEvents.push(withBeat(event, shiftedBeat));
    }

    if (!hasChanges) {
        return { status: 'ready', hasChanges: false, events };
    }

    return { status: 'ready', hasChanges: true, events: nextEvents };
}

function transformEventMap<TRow>({
    eventsByClipId,
    clipsById,
    atBeat,
    beatDelta,
    readBeat,
    withBeat,
}: TransformEventMapInput<TRow>): TransformedEventMap<TRow> {
    let hasChanges = false;
    let nextEventsByClipId = eventsByClipId;

    for (const [clipId, events] of Object.entries(eventsByClipId)) {
        if (events.length === 0) {
            continue;
        }

        const clip = clipsById.get(clipId);
        if (!clip || !clip.eligible || clip.startBeat >= atBeat || clip.endBeat <= atBeat) {
            continue;
        }

        const windowStartMedia = atBeat - clip.startBeat + clip.midiOffsetBeats;
        if (!Number.isFinite(windowStartMedia)) {
            return { status: 'rejected' };
        }

        const transformedEvents = transformEventArray({
            events,
            windowStartMedia,
            beatDelta,
            readBeat,
            withBeat,
        });
        if (transformedEvents.status === 'rejected') {
            return transformedEvents;
        }
        if (!transformedEvents.hasChanges) {
            continue;
        }

        if (!hasChanges) {
            nextEventsByClipId = Object.assign({}, eventsByClipId);
        }
        hasChanges = true;
        nextEventsByClipId[clipId] = transformedEvents.events;
    }

    return { status: 'ready', hasChanges, eventsByClipId: nextEventsByClipId };
}

function takeTargetNoteId(cursor: IdentityCursor, request: MidiGeneratedNoteIdentityRequest): string | null {
    const requestIndex = cursor.requests.length;
    cursor.requests.push(request);

    if (!cursor.targetNoteIds) {
        return `planned-midi-note-${requestIndex}`;
    }

    const targetNoteId = cursor.targetNoteIds[requestIndex];
    if (typeof targetNoteId !== 'string' || targetNoteId.trim().length === 0 || cursor.usedNoteIds.has(targetNoteId)) {
        return null;
    }

    cursor.usedNoteIds.add(targetNoteId);
    return targetNoteId;
}

/** The right clip gets an entry only when it received events, so a split never mints an empty lane. */
function placeSplitEvents<TRow extends SplitEventRow>(
    eventsByClipId: Record<string, TRow[]>,
    command: SplitSourceEventsCommand,
    existingRightEvents: readonly TRow[],
    split: { left: TRow[]; right: TRow[] }
): Record<string, TRow[]> {
    const next = { ...eventsByClipId, [command.sourceClipId]: split.left };
    if (split.right.length > 0) {
        next[command.targetClipId] = [...existingRightEvents, ...split.right];
    }
    return next;
}

/**
 * Copies keep source row order. Ids derive from the target clip id and the
 * source row's index, so the same command on the same state yields the same
 * ids and an undo/redo replay needs no id plan beyond the note identities.
 */
function cloneControllerEvents<TRow extends SplitEventRow>(
    events: readonly TRow[],
    idPrefix: string,
    targetClipId: string
): TRow[] {
    return events.map((event, sourceIndex) => ({ ...event, id: `${idPrefix}:${targetClipId}:${sourceIndex}` }));
}

export const midiGlobalTimeEvents = {
    transformEventArray,
    transformEventMap,
    takeTargetNoteId,
    placeSplitEvents,
    cloneControllerEvents,
};
