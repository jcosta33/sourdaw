import { type PanLawDb } from '#/utils/audioLevelLaw';

import {
    type AudioGraphSetMasterGainCommand,
    type AudioGraphSetMonitorShadowCommand,
    type AudioGraphSetPanLawCommand,
    type AudioGraphSetTransportCommand,
    type AudioGraphSetTransportMapsCommand,
} from '../../models/AudioGraphBackend';
import { type EngineTransportMaps } from '../../models/EngineTransportMaps';

export type SetTransportWire = Readonly<{
    kind: 'set-transport';
    playing: boolean;
    positionSeconds: number;
    locate?: boolean;
}>;

export type SetTransportMapsWire = Readonly<{
    kind: 'set-transport-maps';
    maps: EngineTransportMaps;
    phaseContinuity?: AudioGraphSetTransportMapsCommand['phaseContinuity'];
}>;
export type SetMonitorShadowWire = Readonly<{ kind: 'set-monitor-shadow'; shadowed: boolean }>;
export type SetMasterGainWire = Readonly<{ kind: 'set-master-gain'; gain: number }>;
export type SetPanLawWire = Readonly<{ kind: 'set-pan-law'; panLawDb: PanLawDb; smoothed?: boolean }>;

export type NativeSessionWireCommand =
    SetTransportWire | SetTransportMapsWire | SetMonitorShadowWire | SetMasterGainWire | SetPanLawWire;

export type AudioGraphSessionCommand =
    | AudioGraphSetTransportCommand
    | AudioGraphSetTransportMapsCommand
    | AudioGraphSetMonitorShadowCommand
    | AudioGraphSetMasterGainCommand
    | AudioGraphSetPanLawCommand;

export function serializeSessionCommand(command: AudioGraphSessionCommand): NativeSessionWireCommand {
    switch (command.kind) {
        case 'set-transport': {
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
        case 'set-transport-maps': {
            const { tempo, timeSignature, loopRegion } = command.maps;
            let wireLoopRegion: EngineTransportMaps['loopRegion'] = null;
            if (loopRegion) {
                wireLoopRegion = {
                    enabled: loopRegion.enabled,
                    startSeconds: loopRegion.startSeconds,
                    endSeconds: loopRegion.endSeconds,
                };
                if (loopRegion.authoredBounds) {
                    wireLoopRegion.authoredBounds = {
                        startBeat: loopRegion.authoredBounds.startBeat,
                        endBeat: loopRegion.authoredBounds.endBeat,
                    };
                }
            }
            const wire: {
                kind: 'set-transport-maps';
                maps: EngineTransportMaps;
                phaseContinuity?: AudioGraphSetTransportMapsCommand['phaseContinuity'];
            } = {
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
            if (command.phaseContinuity) {
                wire.phaseContinuity = command.phaseContinuity;
            }
            return wire;
        }
        case 'set-monitor-shadow':
            return { kind: 'set-monitor-shadow', shadowed: command.shadowed };
        case 'set-master-gain':
            return { kind: 'set-master-gain', gain: command.gain };
        case 'set-pan-law': {
            const wire: { kind: 'set-pan-law'; panLawDb: PanLawDb; smoothed?: boolean } = {
                kind: 'set-pan-law',
                panLawDb: command.panLawDb,
            };
            if (command.smoothed !== undefined) {
                wire.smoothed = command.smoothed;
            }
            return wire;
        }
    }
    const unhandled: never = command;
    throw new Error(`unhandled command: ${JSON.stringify(unhandled)}`);
}
