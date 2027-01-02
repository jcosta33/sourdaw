import { type Track } from '#/modules/Arrangement/stores';
import { hasPartialFadeEndpoints } from '#/utils/clipFadeEnvelope';

import { type AudioGraphCommand } from '../../models/AudioGraphBackend';

import { admitNativeClipExpansion } from './admitNativeClipExpansion';
import { audibleFractionalFades } from './audibleFractionalFades';
import { projectOfflineAudioClipPlaybacks, type OfflineProjectableAudioClip } from './projectOfflineAudioClipPlaybacks';
import { scheduleNativeClipCommand } from './scheduleNativeClipCommand';

export type BuildNativeTrackClipCommandsResult =
    | Readonly<{ outcome: 'declined'; reason: string }>
    | Readonly<{ outcome: 'skipped'; remainingClipSlots: number }>
    | Readonly<{ outcome: 'admitted'; commands: AudioGraphCommand[]; remainingClipSlots: number }>;

export type NativeTrackClipScheduleContext = Readonly<{
    buffers: Readonly<{ get: (id: string) => AudioBuffer | undefined }>;
    regionStartBeat: number;
    regionStartSec: number;
    durationSeconds: number;
    regionEndSeconds: number | undefined;
    sampleRate: number;
    projectBeatToSeconds: (beat: number) => number;
    resolveClipTempo: (beat: number) => number;
    audibleDurationSeconds: number;
    supportsFractionalFades: boolean;
    onBufferScheduled: (buffer: AudioBuffer, playbacks: ReturnType<typeof projectOfflineAudioClipPlaybacks>) => void;
    warn: (message: string) => void;
}>;

type ClipCandidate = OfflineProjectableAudioClip & {
    name?: string;
    audioBufferId?: string;
};

function readPlayableClipBuffer(
    buffers: Readonly<{ get: (id: string) => AudioBuffer | undefined }>,
    track: Track,
    clip: ClipCandidate,
    warn: (message: string) => void
): { sourceId: string; buffer: AudioBuffer } | null {
    if (!clip.audioBufferId) {
        return null;
    }
    const buffer = buffers.get(clip.audioBufferId);
    if (!buffer) {
        warn(
            `Audio clip "${clip.name ?? ''}" is missing its audio buffer and will be silent in the export. ` +
                `Try re-importing the file or reloading the project.`
        );
        return null;
    }
    if (clip.endBeat - clip.startBeat <= 0) {
        warn(`Clip "${clip.name || clip.id}" on track "${track.name}" has zero or negative duration and was skipped.`);
        return null;
    }
    return { sourceId: clip.audioBufferId, buffer };
}

export function buildNativeTrackClipCommands(
    context: NativeTrackClipScheduleContext,
    params: {
        track: Track;
        clip: ClipCandidate;
        compensationDelay: number;
        remainingClipSlots: number;
        contributesAudio: boolean;
    }
): BuildNativeTrackClipCommandsResult {
    const {
        buffers,
        regionStartBeat,
        regionStartSec,
        durationSeconds,
        regionEndSeconds,
        sampleRate,
        projectBeatToSeconds,
        resolveClipTempo,
        audibleDurationSeconds,
        supportsFractionalFades,
        onBufferScheduled,
        warn,
    } = context;
    const { track, clip, compensationDelay, remainingClipSlots, contributesAudio } = params;
    if (hasPartialFadeEndpoints(clip)) {
        return {
            outcome: 'declined',
            reason: `track "${track.name}" plays a clip partial fade the native render does not apply`,
        };
    }
    const source = readPlayableClipBuffer(buffers, track, clip, warn);
    if (source === null) {
        return { outcome: 'skipped', remainingClipSlots };
    }

    const playbacks = projectOfflineAudioClipPlaybacks({
        clip,
        bufferDurationSeconds: source.buffer.duration,
        regionStartBeat,
        regionStartSec,
        durationSeconds,
        regionEndSeconds,
        compensationDelay,
        projectBeatToSeconds,
        resolveTempoAtBeat: resolveClipTempo,
        projectWebAudioFades: true,
    });
    const expansion = admitNativeClipExpansion({ iterations: playbacks.length, remainingClipSlots });
    if (!expansion.admitted) {
        warn(
            `Clip "${clip.name || clip.id}" on track "${track.name}" was left out of the export because ` +
                `${expansion.reason}.`
        );
        return { outcome: 'skipped', remainingClipSlots };
    }
    const fractionalFades = playbacks.map((playback) =>
        contributesAudio ? audibleFractionalFades(playback, audibleDurationSeconds) : undefined
    );
    if (!supportsFractionalFades && fractionalFades.some((fade) => fade !== undefined)) {
        return {
            outcome: 'declined',
            reason:
                `clip "${clip.name || clip.id}" on track "${track.name}" has a loop-spanning fade; ` +
                `update the native addon to a version matching the app`,
        };
    }
    onBufferScheduled(source.buffer, playbacks);
    return {
        outcome: 'admitted',
        commands: playbacks.map((playback, index) =>
            scheduleNativeClipCommand(track.id, source, playback, {
                sampleRate,
                fractionalIntervals: fractionalFades[index],
            })
        ),
        remainingClipSlots: remainingClipSlots - playbacks.length,
    };
}
