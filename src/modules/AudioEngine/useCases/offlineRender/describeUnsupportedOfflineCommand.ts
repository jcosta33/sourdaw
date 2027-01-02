import { type AudioGraphCommand } from '../../models/AudioGraphBackend';

/** Command kinds an offline render cannot answer, with the reason a caller needs. */
const UNSUPPORTED_COMMAND_REASONS: Partial<Record<AudioGraphCommand['kind'], string>> = {
    'set-track-input-monitoring': 'an offline render cannot open live input',
    'release-track-input-carrier': 'an offline render does not carry live input',
    'start-grand-boule-preview': 'a Grand Boule preview requires a live native graph',
    'release-grand-boule-preview': 'a Grand Boule preview requires a live native graph',
    'set-grinder-model': 'native prepared NAM operations cannot be executed by the web offline backend',
    'insert-device': 'an offline render builds each device chain once, at strip creation',
    'remove-device': 'an offline render builds each device chain once, at strip creation',
    'connect-clap-aux-return': 'CLAP auxiliary returns require native desktop playback',
    'disconnect-clap-aux-return': 'CLAP auxiliary returns require native desktop playback',
    'connect-vst3-aux-return': 'VST3 auxiliary returns require native desktop playback',
    'disconnect-vst3-aux-return': 'VST3 auxiliary returns require native desktop playback',
    'connect-clap-detector': 'Hosted plugin detector routes require native desktop offline rendering',
    'connect-vst3-detector': 'Hosted plugin detector routes require native desktop offline rendering',
    'clear-clips': 'an offline render schedules each clip once and never re-places a programme',
    'set-transport': "an offline render's transport is fixed by the region it was created for",
    'set-transport-maps': 'an offline render has a fixed tempo map and no live loop region',
    'set-monitor-shadow': 'an offline render has no monitor to shadow: its output is the file, not a speaker',
    'set-master-gain': 'an offline render applies the master level itself, from the project',
    'set-strip-vca-multiplier': 'live VCA changes require a cancelable native queue; offline folds its captured state',
};

/**
 * Why this backend cannot apply `command`, or `null` when it can.
 *
 * Kind alone does not decide it: this backend's material *is* an `AudioBuffer`,
 * so a playback carrying only a `sourceId` names material it has no pool to
 * resolve against. Refusing says so; scheduling nothing would render a rest
 * that reads as a correct file.
 */
export function describeUnsupportedOfflineCommand(command: AudioGraphCommand): string | null {
    if (command.kind === 'hosted-parameter-touch') {
        return 'hosted Touch recording requires the live native callback';
    }
    const byKind = UNSUPPORTED_COMMAND_REASONS[command.kind];
    if (byKind) {
        return byKind;
    }
    if (command.kind === 'write-device-parameter' && command.write.shape === 'hold') {
        return 'device Hold requires a cancelable native queue; the offline device setter has no stamped tail';
    }
    if (command.kind === 'schedule-clip' && command.playback.window !== undefined) {
        return (
            'a clip window is a part cut from a native playback, at a loop seam or a region end; ' +
            'this carrier plays whole playbacks only'
        );
    }
    if (command.kind === 'schedule-clip' && !command.playback.source.buffer) {
        return (
            'this backend resolves clip material from a decoded buffer, and source ' +
            `"${command.playback.source.sourceId}" carried none`
        );
    }
    return null;
}
