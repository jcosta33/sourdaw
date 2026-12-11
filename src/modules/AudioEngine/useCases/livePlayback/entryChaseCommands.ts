import { type AudioGraphCommand } from '../../models/AudioGraphBackend';

import { chaseCommandsOf } from './chaseCommandsOf';
import { isDeviceHeldByNativeSession } from './isDeviceHeldByNativeSession';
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
 * follows this batch, so the pass in flight is not that one).
 *
 * Only a device the session still holds is chased: the pass in flight can name
 * one a removal has taken out, and `graph.rs` refuses a batch naming a device it
 * does not have whole, which would decline the locate itself.
 */
export function entryChaseCommands(landedSeconds: number, admittedFromSeconds: number): AudioGraphCommand[] {
    const commands: AudioGraphCommand[] = [];
    for (const slot of nativeLiveMidiWriter.pass?.targets ?? []) {
        if (!slot.chaseAt || !isDeviceHeldByNativeSession(slot.target.trackId, slot.target.deviceId)) {
            continue;
        }
        commands.push(...chaseCommandsOf(slot.target, slot.chaseAt(landedSeconds, admittedFromSeconds)));
    }
    return commands;
}
