const SUSTAIN_CONTROLLER = 64;
/** The pedal controllers: sustain, sostenuto and soft. */
const PEDAL_CONTROLLERS: ReadonlySet<number> = new Set([SUSTAIN_CONTROLLER, 66, 67]);
const SWITCH_DOWN_VALUE = 64;

export type PedalMove = Readonly<{
    time: number;
    controller: number;
    value: number;
    /** Absent where the carrier addresses the device, not a channel. */
    channel?: number;
}>;

export type PedalLift = Readonly<{ controller: number; channel: number }>;

function pedalKey(move: PedalMove): string {
    return `${move.channel ?? 0}:${move.controller}`;
}

/**
 * Sustain is continuous here, as the clip projection reads it: only zero lifts
 * it. Sostenuto and soft are switches, down from 64, as MIDI reads a switch.
 */
function isPedalDown(controller: number, value: number): boolean {
    if (controller === SUSTAIN_CONTROLLER) {
        return value > 0;
    }
    return value >= SWITCH_DOWN_VALUE;
}

/**
 * The pedals a render must lift at an export's region end, because they are
 * down there and the arrangement lifts them after it.
 *
 * Nothing starts after the region end, so a stored lift past it never plays;
 * left alone, the pedal would hold the notes' decay for the whole tail. The
 * region end then stands in for that dropped release, as a held note's off moves
 * to the end. A pedal with no later release is left as it is, as main leaves
 * it: a whole-song range ends with its content and its last chord keeps its
 * pedal, and a later press alone is no release.
 *
 * A pedal is down when the last move that took effect before `endSeconds` set
 * it down; moves at or after `endSeconds` are not read there. `laterMoves` are
 * the moves of that range the region gate dropped: only a pedal with a release
 * among them (same controller and channel; a clip's closing-line lift counts)
 * is listed. A
 * pedal already up, or never touched, owes nothing, and neither does any other
 * controller. When moves share a time the later one in `moves` holds, as the
 * carriers post them.
 */
export function listHeldPedalLifts(
    moves: readonly PedalMove[],
    endSeconds: number,
    laterMoves: readonly PedalMove[]
): PedalLift[] {
    const releasedLater = new Set(laterMoves.filter((move) => !isPedalDown(move.controller, move.value)).map(pedalKey));
    const lastValueByPedal = new Map<string, { lift: PedalLift; time: number; value: number }>();
    for (const move of moves) {
        if (!PEDAL_CONTROLLERS.has(move.controller) || move.time >= endSeconds) {
            continue;
        }
        const key = pedalKey(move);
        const held = lastValueByPedal.get(key);
        if (held && held.time > move.time) {
            continue;
        }
        lastValueByPedal.set(key, {
            lift: { controller: move.controller, channel: move.channel ?? 0 },
            time: move.time,
            value: move.value,
        });
    }
    const lifts: PedalLift[] = [];
    for (const [key, { lift, value }] of lastValueByPedal) {
        if (releasedLater.has(key) && isPedalDown(lift.controller, value)) {
            lifts.push(lift);
        }
    }
    return lifts;
}
