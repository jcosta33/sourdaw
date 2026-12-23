import {
    reconcileCarriedBendRanges,
    type CarriedBendRecording,
    type EditedClipHead,
    type PlacedCarriedBendRangeMessage,
} from './reconcileCarriedBendRanges';
import {
    carriedBendReturnIdKey,
    isRegisteredParameterController,
    reconcileRegisteredParameterMessages,
    type ChannelRegisteredParameterMessage,
} from './registeredParameterState';

import type { MidiCC, MidiPitchBend } from '../models/MidiNote';

export type SplitSourceEventsCommand = {
    sourceClipId: string;
    targetClipId: string;
    splitBeat: number;
    discardBeforeBeat?: number;
    retainOnSourceWindows?: readonly { start: number; end: number }[];
};

export type SplitEventRow = { id: string; beat: number };

type RetainedWindowSpan = { start: number; end: number };

type IndexedEvent<TRow> = { event: TRow; sourceIndex: number };

type RetainedWindowDeclarationInput<TRow extends SplitEventRow> = {
    windowIndex: number;
    start: number;
    end: number;
    /** State messages already in `left` strictly before `start`, in beat order with list order breaking ties. */
    current: readonly TRow[];
    /** Source state messages strictly before `start`, in beat order with source order breaking ties. */
    target: readonly TRow[];
    /** Original source rows inside `[start, end)`. */
    ownRows: readonly TRow[];
    createId: (key: string) => string;
};

/**
 * Rows that are messages to a per-channel state machine, not values of a lane. A lane's last value says
 * nothing of the state the machine is in (the Null RPN comes after the data entry it closes), so the cut
 * carries the state itself: `declare` returns the rows, on the right clip's origin, that bring a fresh machine
 * to the state the rows before the cut leave, and any that must precede the rows after the cut.
 */
export type StateMessageCarry<TRow extends SplitEventRow> = {
    isStateMessage: (event: TRow) => boolean;
    declare: (input: {
        /** The state messages before the cut, in beat order with source order breaking ties. */
        before: readonly TRow[];
        existingRightEvents: readonly TRow[];
        /** The rows after the cut, rebased onto the right clip's origin. */
        moved: readonly TRow[];
        createId: (key: string) => string;
    }) => DeclaredStateRows<TRow>;
    declareRetainedWindow?: (input: RetainedWindowDeclarationInput<TRow>) => DeclaredStateRows<TRow>;
};

export type DeclaredStateRows<TRow> = {
    /** Ahead of every other row on the head beat. */
    origin: TRow[];
    /** Ahead of the rows after the head that share their beat. */
    beforeMoved: TRow[];
};

export type SplitEventsInput<TRow extends SplitEventRow> = {
    events: TRow[];
    command: SplitSourceEventsCommand;
    existingRightEvents: readonly TRow[];
    /** Rows that share a key share one controller lane; the lane's value in force at the cut is carried per key. */
    laneKey: (event: TRow) => string;
    /**
     * Whether the rows carried onto a head keep the order they were recorded in (by beat, rows on
     * one beat in source order) rather than the order their lanes first appear. A player that reads the last of them that reaches a note needs it (pitch
     * bend, whose lanes overlap); a controller lane's carry is the only one of its lane.
     */
    carriesInRecordedOrder?: boolean;
    idPrefix: string;
    stateMessages?: StateMessageCarry<TRow>;
};

export type RetainedWindowCarry<TRow extends SplitEventRow> = {
    windowIndex: number;
    start: number;
    end: number;
    /** Source rows carried onto this window's head, in the order placed in `left`. */
    carriedFromBefore: TRow[];
    /** Indices in `left` of the carried rows, aligned with `carriedFromBefore`. */
    carriedLeftIndices: number[];
    /** Original source rows belonging to this window (`start <= beat < end`). */
    ownRows: TRow[];
};

export type SplitEventsResult<TRow extends SplitEventRow> =
    | { status: 'rejected' }
    | {
          status: 'ready';
          left: TRow[];
          right: TRow[];
          /** The source rows before the cut whose values the right clip opens with, as the source holds them. */
          carriedFromBefore: TRow[];
          /** The rows after the cut, rebased onto the right clip's origin. */
          moved: TRow[];
          /** Carried and original rows for each gap-preceded comp-retained window on `left`. */
          retainedWindows: RetainedWindowCarry<TRow>[];
      };

/** What the right clip's bend lane takes from the cut: the rows it carries onto its origin, and the rows after it. */
export type RightClipBends = {
    carried: readonly CarriedBendRecording[];
    moved: readonly MidiPitchBend[];
    onCarriedBendBeats?: (beats: number[]) => void;
    retainedWindows?: readonly {
        windowIndex: number;
        carried: readonly CarriedBendRecording[];
        ownBends: readonly MidiPitchBend[];
    }[];
    onRetainedCarriedBendBeats?: (windowIndex: number, beats: number[]) => void;
};

/**
 * Collapses `retainOnSourceWindows` into sorted, disjoint intervals that each have a gap strictly
 * after `keptEnd` (and after the preceding interval). Windows that touch or overlap the kept range
 * or another window never start a new gap-preceded head declaration.
 */
function normalizeGapPrecededWindows(
    windows: readonly RetainedWindowSpan[] | undefined,
    keptEnd: number
): RetainedWindowSpan[] {
    if (!windows || windows.length === 0) {
        return [];
    }
    const sorted = windows.toSorted((left, right) => left.start - right.start || left.end - right.end);
    const result: RetainedWindowSpan[] = [];
    let coveredEnd = keptEnd;

    for (const window of sorted) {
        if (window.start <= coveredEnd) {
            const current = result.at(-1);
            if (current && window.start <= current.end) {
                current.end = Math.max(current.end, window.end);
            }
            coveredEnd = Math.max(coveredEnd, window.end);
            continue;
        }
        result.push({ start: window.start, end: window.end });
        coveredEnd = window.end;
    }

    return result;
}

function placeDeclaration(
    messages: readonly ChannelRegisteredParameterMessage[],
    beat: number,
    createId: (index: number) => string
): MidiCC[] {
    return messages.map(({ channel, controller, value }, index) => ({
        id: createId(index),
        controller,
        value,
        beat,
        channel,
    }));
}

function placePlacedMessages(
    messages: readonly PlacedCarriedBendRangeMessage[],
    createId: (index: number) => string
): MidiCC[] {
    return messages.map(({ channel, controller, value, beat }, index) => ({
        id: createId(index),
        controller,
        value,
        beat,
        channel,
    }));
}

/**
 * The origin rows that declare, per channel, the registered-parameter state the control changes before the
 * cut leave, so the right clip's bend range and selection are those of the source at the cut. A channel whose
 * state the target already opens on keeps its own, as a lane starting at the origin does.
 */
function declareRegisteredParameterRows(
    { before, existingRightEvents, moved, createId }: Parameters<StateMessageCarry<MidiCC>['declare']>[0],
    bends: RightClipBends
): DeclaredStateRows<MidiCC> {
    const owned = new Set(
        existingRightEvents
            .filter((event) => event.beat === 0 && isRegisteredParameterController(event.controller))
            .map((event) => event.channel)
    );
    const target = before.filter((event) => !owned.has(event.channel));
    const declaration = reconcileRegisteredParameterMessages({ current: [], target });
    const head: EditedClipHead = { beat: 0, bends: bends.moved, controlChanges: moved };
    const indexedCarried = bends.carried
        .map((entry, index) => ({ entry, index }))
        .filter(({ entry }) => !owned.has(entry.channel));
    const carried = reconcileCarriedBendRanges({
        opening: declaration,
        before: target,
        carried: indexedCarried.map(({ entry }) => entry),
        head,
    });
    const carriedBendBeats = bends.carried.map(() => 0);
    for (const [filteredIndex, { index }] of indexedCarried.entries()) {
        const beat = carried.carriedBeats[filteredIndex];
        if (beat !== undefined) {
            carriedBendBeats[index] = beat;
        }
    }
    bends.onCarriedBendBeats?.(carriedBendBeats);
    const placedOnHead = placePlacedMessages(carried.onHead, (index) => createId(`rpn-carried-${index}`));
    const placedAfterHead = placePlacedMessages(carried.afterHead, (index) => createId(carriedBendReturnIdKey(index)));
    return {
        origin: [
            ...placeDeclaration(declaration, 0, (index) => createId(`rpn-${index}`)),
            ...placedOnHead.filter((row) => row.beat === 0),
        ],
        beforeMoved: [...placedOnHead.filter((row) => row.beat > 0), ...placedAfterHead],
    };
}

function declareRetainedWindowRegisteredParameterRows(
    input: RetainedWindowDeclarationInput<MidiCC>,
    bends: RightClipBends
): DeclaredStateRows<MidiCC> {
    const opening = reconcileRegisteredParameterMessages({ current: input.current, target: input.target });
    const windowBends = bends.retainedWindows?.find((entry) => entry.windowIndex === input.windowIndex);
    const windowCarried = windowBends?.carried ?? [];
    const carried = reconcileCarriedBendRanges({
        opening: [...input.current, ...opening],
        before: input.target,
        carried: windowCarried,
        head: {
            beat: input.start,
            bends: windowBends?.ownBends ?? [],
            controlChanges: input.ownRows,
        },
        closingLineBeat: input.end,
    });
    if (windowCarried.length > 0) {
        bends.onRetainedCarriedBendBeats?.(input.windowIndex, carried.carriedBeats);
    }
    const placedOnHead = placePlacedMessages(carried.onHead, (index) => input.createId(`rpn-carried-${index}`));
    const placedAfterHead = placePlacedMessages(carried.afterHead, (index) =>
        input.createId(carriedBendReturnIdKey(index))
    );
    return {
        origin: [
            ...placeDeclaration(opening, input.start, (index) => input.createId(`rpn-${index}`)),
            ...placedOnHead.filter((row) => row.beat === input.start),
        ],
        beforeMoved: [...placedOnHead.filter((row) => row.beat > input.start), ...placedAfterHead],
    };
}

export function registeredParameterCarry(bends: RightClipBends): StateMessageCarry<MidiCC> {
    return {
        isStateMessage: (event) => isRegisteredParameterController(event.controller),
        declare: (input) => declareRegisteredParameterRows(input, bends),
        declareRetainedWindow: (input) => declareRetainedWindowRegisteredParameterRows(input, bends),
    };
}

function inRecordedOrder<TCarry extends { event: { beat: number }; sourceIndex: number }>(
    carries: readonly TCarry[]
): TCarry[] {
    return carries.toSorted(
        (left, right) => left.event.beat - right.event.beat || left.sourceIndex - right.sourceIndex
    );
}

function collectLaneCarriesBefore<TRow extends SplitEventRow>(
    events: readonly TRow[],
    beforeBeat: number,
    laneKey: (event: TRow) => string,
    isStateMessage: ((event: TRow) => boolean) | undefined
): Map<string, IndexedEvent<TRow>> {
    const inForce = new Map<string, IndexedEvent<TRow>>();
    for (const [sourceIndex, event] of events.entries()) {
        if (event.beat >= beforeBeat || isStateMessage?.(event)) {
            continue;
        }
        const key = laneKey(event);
        const current = inForce.get(key);
        if (
            !current ||
            current.event.beat < event.beat ||
            (current.event.beat === event.beat && current.sourceIndex < sourceIndex)
        ) {
            inForce.set(key, { event, sourceIndex });
        }
    }
    return inForce;
}

function partitionLeftBuckets<TRow extends SplitEventRow>(
    originalLeft: readonly TRow[],
    windows: readonly RetainedWindowSpan[]
): TRow[][] {
    const buckets: TRow[][] = Array.from({ length: windows.length + 1 }, () => []);
    for (const event of originalLeft) {
        let bucketIndex = windows.length;
        for (const [index, window] of windows.entries()) {
            if (event.beat < window.start) {
                bucketIndex = index;
                break;
            }
        }
        buckets[bucketIndex]?.push(event);
    }
    return buckets;
}

type SynthesizeRetainedWindowsInput<TRow extends SplitEventRow> = {
    events: TRow[];
    originalLeft: TRow[];
    originalLeftIndices: ReadonlySet<number>;
    windows: readonly RetainedWindowSpan[];
    command: SplitSourceEventsCommand;
    laneKey: (event: TRow) => string;
    carriesInRecordedOrder: boolean;
    idPrefix: string;
    stateMessages: StateMessageCarry<TRow> | undefined;
};

function assembleRetainedLeft<TRow extends SplitEventRow>(
    buckets: readonly TRow[][],
    synthesizedByWindow: readonly TRow[][],
    retainedCarries: RetainedWindowCarry<TRow>[]
): TRow[] {
    const left: TRow[] = [];
    for (const [windowIndex, synthesized] of synthesizedByWindow.entries()) {
        left.push(...(buckets[windowIndex] ?? []));
        const synthOffset = left.length;
        const carryMeta = retainedCarries[windowIndex];
        if (carryMeta) {
            carryMeta.carriedLeftIndices = carryMeta.carriedLeftIndices.map((offset) => synthOffset + offset);
        }
        left.push(...synthesized);
    }
    left.push(...(buckets[synthesizedByWindow.length] ?? []));
    return left;
}

function synthesizeRetainedWindows<TRow extends SplitEventRow>({
    events,
    originalLeft,
    originalLeftIndices,
    windows,
    command,
    laneKey,
    carriesInRecordedOrder,
    idPrefix,
    stateMessages,
}: SynthesizeRetainedWindowsInput<TRow>): { left: TRow[]; retainedWindows: RetainedWindowCarry<TRow>[] } {
    const buckets = partitionLeftBuckets(originalLeft, windows);
    const coveredSourceIndices = new Set(originalLeftIndices);
    const synthesizedByWindow: TRow[][] = [];
    const retainedCarries: RetainedWindowCarry<TRow>[] = [];
    const stateInLeft: TRow[] = [];
    let synthesizedCount = 0;

    for (const [windowIndex, window] of windows.entries()) {
        for (const row of buckets[windowIndex] ?? []) {
            if (stateMessages?.isStateMessage(row)) {
                stateInLeft.push(row);
            }
        }
        function createWindowId(key: number | string) {
            return `${idPrefix}:${command.sourceClipId}:retain:${command.targetClipId}:${windowIndex}:${key}`;
        }
        const ownRows = events.filter((event) => event.beat >= window.start && event.beat < window.end);
        const lanesAtStart = new Set(ownRows.filter((event) => event.beat === window.start).map(laneKey));
        const inForce = collectLaneCarriesBefore(events, window.start, laneKey, stateMessages?.isStateMessage);
        const rawCarries = [...inForce].flatMap(([key, carry]) =>
            coveredSourceIndices.has(carry.sourceIndex) || lanesAtStart.has(key) ? [] : [carry]
        );
        const orderedCarries = carriesInRecordedOrder ? inRecordedOrder(rawCarries) : rawCarries;
        const carriedFromBefore = orderedCarries.map(({ event }) => event);
        const carriedLaneRows = orderedCarries.map(({ event, sourceIndex }) => {
            coveredSourceIndices.add(sourceIndex);
            return { ...event, id: createWindowId(sourceIndex), beat: window.start };
        });
        const currentState = stateMessages
            ? stateInLeft.filter((row) => row.beat < window.start).toSorted((left, right) => left.beat - right.beat)
            : [];
        const targetState = stateMessages
            ? events
                  .filter((row) => row.beat < window.start && stateMessages.isStateMessage(row))
                  .toSorted((left, right) => left.beat - right.beat)
            : [];
        const declared = stateMessages?.declareRetainedWindow?.({
            windowIndex,
            start: window.start,
            end: window.end,
            current: currentState,
            target: targetState,
            ownRows,
            createId: createWindowId,
        }) ?? { origin: [], beforeMoved: [] };
        const synthesized = [...declared.origin, ...carriedLaneRows, ...declared.beforeMoved];
        synthesizedCount += synthesized.length;
        synthesizedByWindow.push(synthesized);
        stateInLeft.push(...declared.origin, ...declared.beforeMoved);
        retainedCarries.push({
            windowIndex,
            start: window.start,
            end: window.end,
            carriedFromBefore,
            carriedLeftIndices: orderedCarries.map((_, idx) => declared.origin.length + idx),
            ownRows,
        });
    }

    if (synthesizedCount === 0) {
        return {
            left: originalLeft.length === events.length ? events : originalLeft,
            retainedWindows: retainedCarries,
        };
    }
    return {
        left: assembleRetainedLeft(buckets, synthesizedByWindow, retainedCarries),
        retainedWindows: retainedCarries,
    };
}

/**
 * Partitions recorded controller events at the cut the way notes are: the left
 * clip keeps what precedes the kept range, the deleted window is dropped, and
 * the right clip takes what follows rebased onto its own origin. Every lane
 * whose value in force at the cut was set earlier starts the right clip with
 * that value, so a held pedal or bend keeps sounding across the cut. The
 * messages of a state machine (`stateMessages`) are carried as the state they
 * leave instead, since the last value of each of their lanes does not say it.
 *
 * Each gap-preceded comp-retained window (`retainOnSourceWindows`) likewise
 * declares at its head the lane values and registered-parameter state in force
 * there when the row(s) that set them were dropped in the gap before it.
 */
export function splitSourceEvents<TRow extends SplitEventRow>({
    events,
    command,
    existingRightEvents,
    laneKey,
    carriesInRecordedOrder = false,
    idPrefix,
    stateMessages,
}: SplitEventsInput<TRow>): SplitEventsResult<TRow> {
    const keptEnd = command.discardBeforeBeat ?? command.splitBeat;
    const originalLeft: TRow[] = [];
    const originalLeftIndices = new Set<number>();
    const moved: TRow[] = [];
    const stateBefore: TRow[] = [];
    const inForceAtCut = new Map<string, IndexedEvent<TRow>>();
    function createRightId(key: number | string) {
        return `${idPrefix}:${command.targetClipId}:${key}`;
    }

    for (const [sourceIndex, event] of events.entries()) {
        if (!Number.isFinite(event.beat)) {
            return { status: 'rejected' };
        }
        const retained = command.retainOnSourceWindows?.some(
            (window) => event.beat >= window.start && event.beat < window.end
        );
        if (retained || event.beat < keptEnd) {
            originalLeft.push(event);
            originalLeftIndices.add(sourceIndex);
        }
        if (event.beat < command.splitBeat) {
            if (stateMessages?.isStateMessage(event)) {
                stateBefore.push(event);
                continue;
            }
            const current = inForceAtCut.get(laneKey(event));
            if (!current || current.event.beat <= event.beat) {
                inForceAtCut.set(laneKey(event), { event, sourceIndex });
            }
            continue;
        }

        const rebasedBeat = event.beat - command.splitBeat;
        if (!Number.isFinite(rebasedBeat)) {
            return { status: 'rejected' };
        }
        moved.push({ ...event, id: createRightId(sourceIndex), beat: rebasedBeat });
    }

    const gapWindows = normalizeGapPrecededWindows(command.retainOnSourceWindows, keptEnd);
    const leftResult =
        gapWindows.length > 0
            ? synthesizeRetainedWindows({
                  events,
                  originalLeft,
                  originalLeftIndices,
                  windows: gapWindows,
                  command,
                  laneKey,
                  carriesInRecordedOrder,
                  idPrefix,
                  stateMessages,
              })
            : {
                  left: originalLeft.length === events.length ? events : originalLeft,
                  retainedWindows: [],
              };

    const lanesStartingAtOrigin = new Set(
        [...existingRightEvents, ...moved].filter((event) => event.beat === 0).map(laneKey)
    );
    const declared = stateMessages?.declare({
        before: stateBefore.toSorted((first, second) => first.beat - second.beat),
        existingRightEvents,
        moved,
        createId: createRightId,
    }) ?? { origin: [], beforeMoved: [] };
    const carries = [...inForceAtCut].flatMap(([key, carry]) => (lanesStartingAtOrigin.has(key) ? [] : [carry]));
    const orderedCarries = carriesInRecordedOrder ? inRecordedOrder(carries) : carries;
    const carriedFromBefore = orderedCarries.map(({ event }) => event);
    const carried = orderedCarries.map(({ event, sourceIndex }) => ({
        ...event,
        id: createRightId(sourceIndex),
        beat: 0,
    }));

    return {
        status: 'ready',
        left: leftResult.left,
        right: [...declared.origin, ...carried, ...declared.beforeMoved, ...moved],
        carriedFromBefore,
        moved,
        retainedWindows: leftResult.retainedWindows,
    };
}

/** The right clip gets an entry only when it received events, so a split never mints an empty lane. */
export function placeSplitEvents<TRow extends SplitEventRow>(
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

export function applyCarriedBendBeats(
    right: MidiPitchBend[],
    count: number,
    beats: readonly number[]
): MidiPitchBend[] {
    if (beats.length === 0) {
        return right;
    }
    return right.map((bend, index) => {
        const beat = beats[index];
        if (beat !== undefined && index < count) {
            return { ...bend, beat };
        }
        return bend;
    });
}

export function applyRetainedCarriedBendBeats(
    left: MidiPitchBend[],
    retainedWindows: readonly RetainedWindowCarry<MidiPitchBend>[],
    beatsByWindow: ReadonlyMap<number, readonly number[]>
): MidiPitchBend[] {
    if (beatsByWindow.size === 0) {
        return left;
    }
    let nextLeft: MidiPitchBend[] | undefined;
    for (const window of retainedWindows) {
        const beats = beatsByWindow.get(window.windowIndex);
        if (!beats) {
            continue;
        }
        for (const [offset, leftIndex] of window.carriedLeftIndices.entries()) {
            const beat = beats[offset];
            const current = left[leftIndex];
            if (beat === undefined || !current || current.beat === beat) {
                continue;
            }
            nextLeft ??= [...left];
            nextLeft[leftIndex] = { ...current, beat };
        }
    }
    return nextLeft ?? left;
}
