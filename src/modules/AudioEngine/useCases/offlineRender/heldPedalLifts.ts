/** The pedal controllers: sustain, sostenuto and soft. Down at 64 and above, as MIDI reads a switch. */
const PEDAL_CONTROLLERS: ReadonlySet<number> = new Set([64, 66, 67]);
const PEDAL_DOWN_VALUE = 64;

export type PedalMove = Readonly<{
    time: number;
    controller: number;
    value: number;
    /** Absent where the carrier addresses the device, not a channel. */
    channel?: number;
}>;

export type PedalLift = Readonly<{ controller: number; channel: number }>;

/**
 * The pedals still down when an export's region ends, so the render can lift
 * them there.
 *
 * Nothing starts after the region end, so a stored lift past it never plays;
 * left alone, the pedal would hold the notes' decay for the whole tail. A pedal
 * is down when the last move that took effect before `endSeconds` set it to
 * 64 or more; moves at or after `endSeconds` are not read. A pedal already up,
 * or never touched, owes nothing, and neither does any other controller. When
 * moves share a time the later one in `moves` holds, as the carriers post them.
 */
export function listHeldPedalLifts(moves: readonly PedalMove[], endSeconds: number): PedalLift[] {
    const lastValueByPedal = new Map<string, { lift: PedalLift; time: number; value: number }>();
    for (const move of moves) {
        if (!PEDAL_CONTROLLERS.has(move.controller) || move.time >= endSeconds) {
            continue;
        }
        const channel = move.channel ?? 0;
        const key = `${channel}:${move.controller}`;
        const held = lastValueByPedal.get(key);
        if (held && held.time > move.time) {
            continue;
        }
        lastValueByPedal.set(key, {
            lift: { controller: move.controller, channel },
            time: move.time,
            value: move.value,
        });
    }
    const lifts: PedalLift[] = [];
    for (const { lift, value } of lastValueByPedal.values()) {
        if (value >= PEDAL_DOWN_VALUE) {
            lifts.push(lift);
        }
    }
    return lifts;
}
