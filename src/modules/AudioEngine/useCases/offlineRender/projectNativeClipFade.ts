/**
 * One projected playback's fades, in the vocabulary `schedule-clip` takes.
 *
 * Shared by the two producers that emit `schedule-clip` — the desktop export
 * (`renderOfflineWithNativeEngine`) and the live session
 * (`projectLiveGraphProgramme`) — so both renders run one arithmetic.
 *
 * The shared fade clamp (`clampClipFadeInDurationSeconds` /
 * `clampClipFadeOutStartSeconds`) is the single source of truth for how long a
 * scheduled fade may occupy: never shorter than the anti-click micro-fade,
 * never longer than half the audible play duration. This projector calls it
 * rather than re-deriving the arithmetic, so a native render agrees with the
 * audible path.
 *
 * The clamp speaks in durations and starts; `schedule-clip`'s `fadeIn`/`fadeOut`
 * speak in absolute endpoints (`reachesFullAt`, `beginsAt`) on the playback's
 * clock. A fade-in's requested duration is `userEndSec - startSec`, clamped and
 * added back to `startSec`; a fade-out's requested start is clamped directly.
 *
 * A fade-out's clamped start is still capped to the playback's end because
 * `projectOfflineAudioClipPlaybacks` derives a fade endpoint from the clip's
 * beats while the playback's bounds come from what is actually heard. A slipped
 * clip (negative `audioOffsetBeats`) makes the sound begin later than the clip
 * does, and a clip longer than its material makes the sound end earlier, so the
 * clip's end can sit past the playback's end. The clamp holds a fade-out start
 * to `>= playbackStart` and `>= end - half` but never `<= end`; a further
 * `Math.min(endSec, …)` folds that case back down. The native mapper refuses a
 * fade-out that begins after the clip ends — a one-frame rounding tolerance
 * aside — and a refusal is whole-batch, so this fold keeps a truncated clip's
 * export and session alive.
 *
 * The Web Audio path clamps by construction: a ramp completing before the
 * source starts or beginning after it stops is inaudible. A clamped endpoint
 * collapses to a zero-length user fade, which the engine reads as the
 * anti-click micro-fade.
 */

import {
    MICRO_FADE_SECONDS,
    clampClipFadeInDurationSeconds,
    clampClipFadeOutStartSeconds,
} from '#/utils/clipFadeScheduleClamp';

import { type AudioGraphClipFade } from '../../models/AudioGraphBackend';

export type NativeClipFadeInput = Readonly<{
    /** The playback's own first heard second — `startSec` on the projection. */
    startSec: number;
    /** How long it sounds, after every trim and material bound — `playDuration`. */
    playDuration: number;
    fadeIn?: Readonly<{ userEndSec?: number }>;
    fadeOut?: Readonly<{ userStartSec?: number }>;
}>;

export function projectNativeClipFade(input: NativeClipFadeInput): AudioGraphClipFade {
    const { startSec, playDuration, fadeIn, fadeOut } = input;
    const endSec = startSec + playDuration;
    return {
        ...(fadeIn
            ? {
                  fadeIn:
                      fadeIn.userEndSec === undefined
                          ? {}
                          : {
                                reachesFullAt:
                                    startSec +
                                    clampClipFadeInDurationSeconds(
                                        fadeIn.userEndSec - startSec,
                                        playDuration,
                                        MICRO_FADE_SECONDS
                                    ),
                            },
              }
            : {}),
        ...(fadeOut
            ? {
                  fadeOut:
                      fadeOut.userStartSec === undefined
                          ? {}
                          : {
                                beginsAt: Math.min(
                                    endSec,
                                    clampClipFadeOutStartSeconds(fadeOut.userStartSec, startSec, playDuration)
                                ),
                            },
              }
            : {}),
        microFadeSeconds: MICRO_FADE_SECONDS,
    };
}
