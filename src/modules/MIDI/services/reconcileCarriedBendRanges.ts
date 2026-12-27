import { SAME_BEAT_TOLERANCE } from '../models/SameBeatTolerance';
import { SEQUENCER_TICK_BEATS } from '../models/SequencerTick';

import {
    isRegisteredParameterController,
    reconcileRegisteredParameterMessages,
    SECOND_CARRY_BEAT_OFFSET,
    type ChannelRegisteredParameterMessage,
} from './registeredParameterState';

export { SECOND_CARRY_BEAT_OFFSET };

/** A bend a cut carries onto the head of the clip it opens, and the beat its row was recorded at on the source. */
export type CarriedBendRecording = { channel: number; recordedBeat: number };

type BeatRegisteredParameterMessage = ChannelRegisteredParameterMessage & { beat: number };

export type PlacedCarriedBendRangeMessage = ChannelRegisteredParameterMessage & { beat: number };

export type CarriedBendRangeMessages = {
    /**
     * On the head (or at `secondBeat` when a second carry on the same channel has a different recorded state
     * and does not yet restore the cut state): they bring each channel to the state its carried row was recorded under.
     */
    onHead: PlacedCarriedBendRangeMessage[];
    /**
     * Just after the head (`carriedBendReturnBeat`), or at `secondBeat` when the second carry already restores
     * the cut state: they return each channel to the state at the cut.
     */
    afterHead: PlacedCarriedBendRangeMessage[];
    /** The beat each entry of `carried` is placed at on the edited clip, aligned with `carried` by index. */
    carriedBeats: number[];
};

type PlayedRow = { channel: number; beat: number };

/** Where the edited clip's head plays, and the rows of its own the clip plays from there, its carries excluded. */
export type EditedClipHead = {
    beat: number;
    bends: readonly PlayedRow[];
    controlChanges: readonly (PlayedRow & { controller: number })[];
};

/**
 * The channels whose state a row of the edited clip's own reads or writes on its head: a bend or a
 * registered-parameter message within the same-beat tolerance of it, which `createStoredBendRangeReader` reads
 * with the rows on the head. The carried bend is replaced, or the state it would be read under rewritten, at the
 * instant it starts, so the channel keeps the state at the cut, as a lane starting at the head does.
 */
function channelsAddressedOnHead(head: EditedClipHead): Set<number> {
    function onHead(row: PlayedRow): boolean {
        return row.beat <= head.beat + SAME_BEAT_TOLERANCE;
    }
    return new Set(
        [
            ...head.bends.filter(onHead),
            ...head.controlChanges.filter((row) => onHead(row) && isRegisteredParameterController(row.controller)),
        ].map(({ channel }) => channel)
    );
}

/**
 * Where the messages that follow a carried bend go: one tick after the head, so a bend placed anywhere after the
 * carried one, now or by a later edit, reads the state at the cut; earlier still when a row of the clip's own plays
 * within that tick, so that row reads it too. Not on the head itself, because the range reader reads every message
 * on the head before the carried bend.
 */
export function carriedBendReturnBeat(head: EditedClipHead): number {
    return [...head.bends, ...head.controlChanges].reduce(
        (returnBeat, { beat }) => (beat > head.beat + SAME_BEAT_TOLERANCE ? Math.min(returnBeat, beat) : returnBeat),
        head.beat + SEQUENCER_TICK_BEATS
    );
}

type IndexedCarry = { recordedBeat: number; index: number };

function groupCarriesByChannel(carried: readonly CarriedBendRecording[]): Map<number, IndexedCarry[]> {
    const grouped = new Map<number, IndexedCarry[]>();
    for (const [index, { channel, recordedBeat }] of carried.entries()) {
        const list = grouped.get(channel) ?? [];
        list.push({ recordedBeat, index });
        grouped.set(channel, list);
    }
    for (const list of grouped.values()) {
        list.sort((left, right) => left.recordedBeat - right.recordedBeat || left.index - right.index);
    }
    return grouped;
}

function placeAtBeat(
    messages: readonly ChannelRegisteredParameterMessage[],
    beat: number
): PlacedCarriedBendRangeMessage[] {
    return messages.map((message) => ({ ...message, beat }));
}

/**
 * The messages that keep bends carried onto a cut at the range each row was recorded under. Before the cut each
 * row is a carry, read at the beat it was recorded at (`projectChannelBend`); on the edited clip's head it is an
 * ordinary row, read under the state in force there, which is the state at the cut. A channel whose carried row
 * was recorded under the state at the cut gets nothing, and neither does one the clip's own rows address on its
 * head (`channelsAddressedOnHead`).
 *
 * When one channel carries two bends recorded under different states (its unscoped row and its channel-scoped
 * recorded wheel) and the window before the return leaves room, the second carry and its declaration sit at
 * `secondBeat = head.beat + SECOND_CARRY_BEAT_OFFSET` (clamped to the midpoint to `returnBeat`), keeping both
 * carries on the head's sample frame while giving each its own recorded bend range.
 *
 * The recorded state is the one `createStoredBendRangeReader` reads at the recorded beat: every message up to it,
 * within the same-beat tolerance.
 */
export function reconcileCarriedBendRanges({
    opening,
    before,
    carried,
    head,
    closingLineBeat,
}: {
    /** The messages the edited clip reads up to and on its head, the declaration that opens it included, in order. */
    opening: readonly ChannelRegisteredParameterMessage[];
    /** The source's messages before the cut, at their beats on the source, in the order the machine reads them. */
    before: readonly BeatRegisteredParameterMessage[];
    carried: readonly CarriedBendRecording[];
    head: EditedClipHead;
    /** Optional closing line bound (used by glue so the return never lands past the next source's head). */
    closingLineBeat?: number;
}): CarriedBendRangeMessages {
    const returnBeat = Math.min(carriedBendReturnBeat(head), closingLineBeat ?? Number.POSITIVE_INFINITY);
    const carriedBeats = carried.map(() => head.beat);
    const messages: CarriedBendRangeMessages = { onHead: [], afterHead: [], carriedBeats };
    const addressedOnHead = channelsAddressedOnHead(head);

    for (const [channel, entries] of groupCarriesByChannel(carried)) {
        if (addressedOnHead.has(channel)) {
            continue;
        }
        const first = entries[0];
        const last = entries.at(-1);
        if (!first || !last) {
            continue;
        }
        const openingOnChannel = opening.filter((message) => message.channel === channel);
        const beforeOnChannel = before.filter((message) => message.channel === channel);
        function targetFor(recordedBeat: number): BeatRegisteredParameterMessage[] {
            return beforeOnChannel.filter((message) => message.beat <= recordedBeat + SAME_BEAT_TOLERANCE);
        }

        const firstTarget = targetFor(first.recordedBeat);
        const lastTarget = targetFor(last.recordedBeat);
        const hasDistinctDualCarry =
            entries.length >= 2 &&
            returnBeat - head.beat > 2 * SAME_BEAT_TOLERANCE &&
            reconcileRegisteredParameterMessages({ current: firstTarget, target: lastTarget }).length > 0;

        if (!hasDistinctDualCarry) {
            const toRecorded = reconcileRegisteredParameterMessages({
                current: openingOnChannel,
                target: lastTarget,
            });
            if (toRecorded.length === 0) {
                continue;
            }
            messages.onHead.push(...placeAtBeat(toRecorded, head.beat));
            const toCut = reconcileRegisteredParameterMessages({
                current: [...openingOnChannel, ...toRecorded],
                target: beforeOnChannel,
            });
            messages.afterHead.push(...placeAtBeat(toCut, returnBeat));
            continue;
        }

        const secondBeat = Math.min(head.beat + SECOND_CARRY_BEAT_OFFSET, head.beat + (returnBeat - head.beat) / 2);
        carriedBeats[last.index] = secondBeat;
        const toFirst = reconcileRegisteredParameterMessages({ current: openingOnChannel, target: firstTarget });
        messages.onHead.push(...placeAtBeat(toFirst, head.beat));
        const afterFirst = [...openingOnChannel, ...toFirst];
        const toSecond = reconcileRegisteredParameterMessages({ current: afterFirst, target: lastTarget });
        const toCut = reconcileRegisteredParameterMessages({
            current: [...afterFirst, ...toSecond],
            target: beforeOnChannel,
        });
        if (toCut.length === 0) {
            // `toSecond` already restores the cut state; placing it in `afterHead` marks it as the return family.
            messages.afterHead.push(...placeAtBeat(toSecond, secondBeat));
        } else {
            messages.onHead.push(...placeAtBeat(toSecond, secondBeat));
            messages.afterHead.push(...placeAtBeat(toCut, returnBeat));
        }
    }
    return messages;
}
