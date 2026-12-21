import { type AudioGraphCommand } from '../../models/AudioGraphBackend';

import { chaseCommandsOf } from './chaseCommandsOf';
import { isDeviceHeldByNativeSession } from './isDeviceHeldByNativeSession';
import { loopRegionOfPassEnteredAt } from './loopRegionOfPassEnteredAt';
import { nativeLiveMidiWriter } from './nativeLiveMidiWriterState';

/**
 * The state each hosted instrument holds where the engine lands, as
 * `chase-midi-channel` commands for the batch that moves the transport (a roll,
 * a locate). Folded at the final admission, because a start asked for at one
 * position can roll from another (a projected roll, a loop wrap), and a chase
 * folded at the asked-for position would restore the wrong state. It rides
 * after the `set-transport`: the engine banks it in the drain that moves the
 * playhead, behind the lifts the move owes and ahead of any stored message the
 * old store still delivers from the new position, so what the stored material
 * presses or lifts afterwards is not overwritten by a stale chase.
 *
 * `admittedFromSeconds` is where the pass that renders after the edge enters:
 * the position a roll armed it at, the target of a locate (whose re-arm
 * follows this batch, so the pass in flight is not that one). Whether that pass
 * wraps, and over which loop start, is decided from that entry by the rule the
 * arm itself uses (`loopRegionOfPassEnteredAt`), never from the pass in flight:
 * a pass armed at or past the loop end does not loop, and a locate from it into
 * the loop still renders a looping pass.
 *
 * Only a device the session still holds is chased: the pass in flight can name
 * one a removal has taken out, and `graph.rs` refuses a batch naming a device it
 * does not have whole, which would decline the locate itself.
 */
export function entryChaseCommands(landedSeconds: number, admittedFromSeconds: number): AudioGraphCommand[] {
    const { pass } = nativeLiveMidiWriter;
    if (!pass) {
        return [];
    }
    const entry = {
        admittedFromSeconds,
        loopStartSeconds: loopRegionOfPassEnteredAt(admittedFromSeconds, pass.sampleRate)?.startSeconds ?? null,
    };
    const commands: AudioGraphCommand[] = [];
    for (const slot of pass.targets) {
        if (!slot.chaseAt || !isDeviceHeldByNativeSession(slot.target.trackId, slot.target.deviceId)) {
            continue;
        }
        commands.push(...chaseCommandsOf(slot.target, slot.chaseAt(landedSeconds, entry)));
    }
    return commands;
}
