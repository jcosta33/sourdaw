import {
    type AudioGraphCommand,
    type AudioGraphRouteTarget,
    type AudioGraphSendTap,
} from '../../models/AudioGraphBackend';

import { type NativeDetectorWireCommand, serializeSavedDetectorCommand } from './serializeDetectorCommand';

export const ROUTE_COMMAND_KINDS = [
    'connect-clap-aux-return',
    'disconnect-clap-aux-return',
    'connect-vst3-aux-return',
    'disconnect-vst3-aux-return',
    'connect-clap-detector',
    'connect-vst3-detector',
    'set-track-output',
    'add-send',
    'remove-send',
] as const;

export type AudioGraphRoutingCommand = Extract<AudioGraphCommand, { kind: (typeof ROUTE_COMMAND_KINDS)[number] }>;
export const ROUTE_COMMAND_SET: ReadonlySet<AudioGraphCommand['kind']> = new Set(ROUTE_COMMAND_KINDS);

export type NativeRoutingWireCommand =
    | Extract<
          AudioGraphCommand,
          {
              kind:
                  | 'connect-clap-aux-return'
                  | 'disconnect-clap-aux-return'
                  | 'connect-vst3-aux-return'
                  | 'disconnect-vst3-aux-return';
              connectedBatch?: never;
          }
      >
    | Readonly<{
          kind: 'disconnect-live-clap-aux-return' | 'disconnect-live-vst3-aux-return';
          busId: string;
          engineIncarnation: string;
          connectedBatch: number;
      }>
    | NativeDetectorWireCommand
    | Readonly<{ kind: 'set-track-output'; trackId: string; target: AudioGraphRouteTarget }>
    | Readonly<{
          kind: 'add-send';
          trackId: string;
          busId: string;
          tap: AudioGraphSendTap;
          level: number;
          soloGated?: boolean;
      }>
    | Readonly<{ kind: 'remove-send'; trackId: string; busId: string }>;

type AuxReturnCommand = Extract<
    AudioGraphRoutingCommand,
    {
        kind:
            | 'connect-clap-aux-return'
            | 'disconnect-clap-aux-return'
            | 'connect-vst3-aux-return'
            | 'disconnect-vst3-aux-return';
    }
>;

function serializeAuxReturnCommand(command: AuxReturnCommand): NativeRoutingWireCommand {
    switch (command.kind) {
        case 'connect-clap-aux-return': {
            const { deviceId, instanceId, layoutWitness, portId } = command.source;
            return {
                kind: 'connect-clap-aux-return',
                sourceTrackId: command.sourceTrackId,
                busId: command.busId,
                source: { deviceId, instanceId, layoutWitness, portId },
            };
        }
        case 'disconnect-clap-aux-return':
            if (command.connectedBatch !== undefined) {
                return { ...command, kind: 'disconnect-live-clap-aux-return' };
            }
            return command;
        case 'connect-vst3-aux-return': {
            const { deviceId, instanceId, layoutWitness, portName } = command.source;
            return {
                kind: 'connect-vst3-aux-return',
                sourceTrackId: command.sourceTrackId,
                busId: command.busId,
                source: { deviceId, instanceId, layoutWitness, portName },
            };
        }
        case 'disconnect-vst3-aux-return':
            if (command.connectedBatch !== undefined) {
                return { ...command, kind: 'disconnect-live-vst3-aux-return' };
            }
            return command;
    }
    const unhandled: never = command;
    throw new Error(`unhandled command: ${JSON.stringify(unhandled)}`);
}

export function serializeRoutingCommand(command: AudioGraphRoutingCommand): NativeRoutingWireCommand {
    switch (command.kind) {
        case 'connect-clap-aux-return':
        case 'disconnect-clap-aux-return':
        case 'connect-vst3-aux-return':
        case 'disconnect-vst3-aux-return':
            return serializeAuxReturnCommand(command);
        case 'connect-clap-detector':
        case 'connect-vst3-detector':
            return serializeSavedDetectorCommand(command);
        case 'set-track-output':
            return { kind: 'set-track-output', trackId: command.trackId, target: command.target };
        case 'add-send': {
            const wire: NativeRoutingWireCommand = {
                kind: 'add-send',
                trackId: command.trackId,
                busId: command.busId,
                tap: command.tap,
                level: command.level,
            };
            return command.soloGated !== undefined ? { ...wire, soloGated: command.soloGated } : wire;
        }
        case 'remove-send':
            return { kind: 'remove-send', trackId: command.trackId, busId: command.busId };
    }
    const unhandled: never = command;
    throw new Error(`unhandled command: ${JSON.stringify(unhandled)}`);
}
