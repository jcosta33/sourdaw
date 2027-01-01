import {
    type AudioGraphCommand,
    type AudioGraphRouteTarget,
    type AudioGraphSendTap,
} from '../../models/AudioGraphBackend';

export const ROUTE_COMMAND_KINDS = [
    'connect-clap-aux-return',
    'disconnect-clap-aux-return',
    'set-track-output',
    'add-send',
    'remove-send',
] as const;

export type AudioGraphRoutingCommand = Extract<AudioGraphCommand, { kind: (typeof ROUTE_COMMAND_KINDS)[number] }>;
export const ROUTE_COMMAND_SET: ReadonlySet<AudioGraphCommand['kind']> = new Set(ROUTE_COMMAND_KINDS);

export type NativeRoutingWireCommand =
    | Extract<
          AudioGraphCommand,
          { kind: 'connect-clap-aux-return' | 'disconnect-clap-aux-return'; connectedBatch?: never }
      >
    | Readonly<{
          kind: 'disconnect-live-clap-aux-return';
          busId: string;
          engineIncarnation: string;
          connectedBatch: number;
      }>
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

export function serializeRoutingCommand(command: AudioGraphRoutingCommand): NativeRoutingWireCommand {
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
