import { type AudioGraphSetTransportMapsCommand } from '../../models/AudioGraphBackend';
import { type EngineTransportMaps } from '../../models/EngineTransportPosition';

export type SetTransportMapsWire = Readonly<{ kind: 'set-transport-maps'; maps: EngineTransportMaps }>;

export function serializeTransportMaps(command: AudioGraphSetTransportMapsCommand): SetTransportMapsWire {
    const { tempo, timeSignature, loopRegion } = command.maps;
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
            loopRegion: loopRegion
                ? {
                      enabled: loopRegion.enabled,
                      startSeconds: loopRegion.startSeconds,
                      endSeconds: loopRegion.endSeconds,
                  }
                : null,
        },
    };
}
