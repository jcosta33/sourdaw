import { type AudioGraphCommand } from '../../models/AudioGraphBackend';

import { chaseCommandsOf } from './chaseCommandsOf';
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
 */
export function entryChaseCommands(landedSeconds: number): AudioGraphCommand[] {
    return (nativeLiveMidiWriter.pass?.targets ?? []).flatMap((slot) =>
        slot.chaseAt ? chaseCommandsOf(slot.target, slot.chaseAt(landedSeconds)) : []
    );
}
