import {
    type AudioGraphSetTransportCommand,
    type AudioGraphSetTransportMapsCommand,
} from '../../models/AudioGraphBackend';
import { type EngineTransportMaps } from '../../models/EngineTransportPosition';

export type SetTransportWire = Readonly<{
    kind: 'set-transport';
    playing: boolean;
    positionSeconds: number;
    locate?: boolean;
}>;

export type SetTransportMapsWire = Readonly<{ kind: 'set-transport-maps'; maps: EngineTransportMaps }>;

export function serializeTransportCommand(
    command: AudioGraphSetTransportCommand | AudioGraphSetTransportMapsCommand
): SetTransportWire | SetTransportMapsWire {
    if (command.kind === 'set-transport') {
        const wire: { kind: 'set-transport'; playing: boolean; positionSeconds: number; locate?: boolean } = {
            kind: 'set-transport',
            playing: command.playing,
            positionSeconds: command.positionSeconds,
        };
        if (command.locate === false) {
            wire.locate = false;
        }
        return wire;
    }
    const { tempo, timeSignature, loopRegion } = command.maps;
    let wireLoopRegion: EngineTransportMaps['loopRegion'] = null;
    if (loopRegion) {
        wireLoopRegion = {
            enabled: loopRegion.enabled,
            startSeconds: loopRegion.startSeconds,
            endSeconds: loopRegion.endSeconds,
        };
    }
    return {
        kind: 'set-transport-maps',
        maps: {
            tempo: tempo.map((segment) => ({
                startSeconds: segment.startSeconds,
                beatsPerMinute: segment.beatsPerMinute,
            })),
            timeSignature: timeSignature.map((segment) => ({
                startSeconds: segment.startSeconds,
                numerator: segment.numerator,
                denominator: segment.denominator,
            })),
            loopRegion: wireLoopRegion,
        },
    };
}
