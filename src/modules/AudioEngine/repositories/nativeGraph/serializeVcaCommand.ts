import { type AudioGraphCommand } from '../../models/AudioGraphBackend';

const VCA_COMMAND_KINDS = [
    'create-vca-track',
    'remove-vca-track',
    'set-vca-multiplier',
    'set-vca-mute',
    'set-vca-solo',
    'set-strip-vca-assignment',
    'set-strip-solo',
    'set-strip-solo-safe',
] as const;

export type AudioGraphVcaCommand = Extract<AudioGraphCommand, { kind: (typeof VCA_COMMAND_KINDS)[number] }>;

export type NativeVcaWireCommand =
    | Readonly<{
          kind: 'create-vca-track';
          vcaId: string;
          name?: string;
          gain?: number;
          muted?: boolean;
          soloed?: boolean;
      }>
    | Readonly<{ kind: 'remove-vca-track'; vcaId: string }>
    | Readonly<{ kind: 'set-vca-multiplier'; vcaId: string; multiplier: number }>
    | Readonly<{ kind: 'set-vca-mute'; vcaId: string; muted: boolean }>
    | Readonly<{ kind: 'set-vca-solo'; vcaId: string; soloed: boolean }>
    | Readonly<{ kind: 'set-strip-vca-assignment'; trackId: string; vcaId: string | null }>
    | Readonly<{ kind: 'set-strip-solo'; trackId: string; soloed: boolean }>
    | Readonly<{ kind: 'set-strip-solo-safe'; trackId: string; soloSafe: boolean }>;

const VCA_COMMANDS: ReadonlySet<AudioGraphCommand['kind']> = new Set(VCA_COMMAND_KINDS);

export function isVcaCommand(command: AudioGraphCommand): command is AudioGraphVcaCommand {
    return VCA_COMMANDS.has(command.kind);
}

export function serializeVcaCommand(command: AudioGraphVcaCommand): NativeVcaWireCommand {
    switch (command.kind) {
        case 'create-vca-track':
            return {
                kind: 'create-vca-track',
                vcaId: command.vcaId,
                ...(command.name !== undefined ? { name: command.name } : {}),
                ...(command.gain !== undefined ? { gain: command.gain } : {}),
                ...(command.muted !== undefined ? { muted: command.muted } : {}),
                ...(command.soloed !== undefined ? { soloed: command.soloed } : {}),
            };
        case 'remove-vca-track':
            return { kind: 'remove-vca-track', vcaId: command.vcaId };
        case 'set-vca-multiplier':
            return { kind: 'set-vca-multiplier', vcaId: command.vcaId, multiplier: command.multiplier };
        case 'set-vca-mute':
            return { kind: 'set-vca-mute', vcaId: command.vcaId, muted: command.muted };
        case 'set-vca-solo':
            return { kind: 'set-vca-solo', vcaId: command.vcaId, soloed: command.soloed };
        case 'set-strip-vca-assignment':
            return { kind: 'set-strip-vca-assignment', trackId: command.trackId, vcaId: command.vcaId };
        case 'set-strip-solo':
            return { kind: 'set-strip-solo', trackId: command.trackId, soloed: command.soloed };
        case 'set-strip-solo-safe':
            return { kind: 'set-strip-solo-safe', trackId: command.trackId, soloSafe: command.soloSafe };
    }
    const unhandled: never = command;
    throw new Error(`unhandled command: ${JSON.stringify(unhandled)}`);
}
