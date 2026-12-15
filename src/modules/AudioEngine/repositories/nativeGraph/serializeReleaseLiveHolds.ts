import { type AudioGraphLiveHold, type AudioGraphReleaseLiveHoldsCommand } from '../../models/AudioGraphBackend';

type ReleaseLiveHoldsWire = { kind: 'release-live-holds'; channel?: number; holds?: readonly AudioGraphLiveHold[] };

/** An absent channel or holds stays absent on the wire: the engine reads absence as "all". */
export function serializeReleaseLiveHolds(command: AudioGraphReleaseLiveHoldsCommand): ReleaseLiveHoldsWire {
    const wire: ReleaseLiveHoldsWire = { kind: command.kind };
    if (command.channel !== undefined) {
        wire.channel = command.channel;
    }
    if (command.holds !== undefined) {
        wire.holds = command.holds;
    }
    return wire;
}
