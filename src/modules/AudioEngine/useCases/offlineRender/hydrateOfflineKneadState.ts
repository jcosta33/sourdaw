import { type ClipKneadState } from '#/modules/Arrangement/stores';
import { resolveAudioSourceOffsetSeconds } from '#/utils/audioSourceTime';

import { isKneadDevice } from '../../engine/KneadNode';

import { resolveWorkletPort } from './resolveWorkletPort';

type OfflineKneadClipSource = {
    readonly id: string;
    readonly startBeat: number;
    readonly endBeat: number;
    readonly audioOffsetSeconds?: number;
    readonly audioOffsetBeats?: number;
    readonly kneadState?: ClipKneadState;
};

type OfflineKneadDeviceEntry = {
    readonly deviceType: string;
    readonly node: { readonly inputNode: AudioNode };
};

type OfflineKneadClip = ClipKneadState & {
    startBeat: number;
    endBeat: number;
    startSeconds: number;
    /** Song-time bounds the worklet selects the clip by, the clock live transports publish as a beat. */
    startSongSeconds: number;
    endSongSeconds: number;
};

export type HydrateOfflineKneadStateInput = {
    clips: readonly OfflineKneadClipSource[];
    deviceEntries: readonly OfflineKneadDeviceEntry[];
    projectBeatToSeconds: (beat: number) => number;
    resolveTempoAtBeat: (beat: number) => number;
    /** Song time the clip scheduler places at the start of the render region. */
    regionStartSeconds: number;
    /** Dynamics warm-up the clip schedule adds to the strip's placement. */
    warmupDelaySeconds?: number;
};

/**
 * Give each offline Knead strip the clip state and song clock that playback
 * receives from `syncKneadToEngine`.
 *
 * The offline chain builds its own worklet and has no transport SharedArrayBuffer.
 * Without this, a mixdown, stem, freeze or bounce runs the Knead device with empty
 * state and a zero shift, so every uncommitted pitch edit disappears. The clock is
 * the scheduler's own mapping at the worklet input: the region start less the
 * dynamics warm-up the clip schedule adds, and not the track's compensation delay.
 */
export function hydrateOfflineKneadState({
    clips: sources,
    deviceEntries,
    projectBeatToSeconds,
    resolveTempoAtBeat,
    regionStartSeconds,
    warmupDelaySeconds = 0,
}: HydrateOfflineKneadStateInput): void {
    const kneadEntries = deviceEntries.filter((entry) => isKneadDevice(entry.deviceType));
    if (kneadEntries.length === 0) {
        return;
    }
    const clockOffsetSeconds = regionStartSeconds - warmupDelaySeconds;

    const clips: Record<string, OfflineKneadClip> = {};
    for (const clip of sources) {
        const kneadState = clip.kneadState;
        if (!kneadState) {
            continue;
        }
        const startSongSeconds = projectBeatToSeconds(clip.startBeat);
        const endSongSeconds = projectBeatToSeconds(clip.endBeat);
        const audioOffsetSeconds = resolveAudioSourceOffsetSeconds(clip, resolveTempoAtBeat(clip.startBeat));
        clips[clip.id] = {
            ...kneadState,
            startBeat: clip.startBeat,
            endBeat: clip.endBeat,
            startSeconds: startSongSeconds - audioOffsetSeconds,
            startSongSeconds,
            endSongSeconds,
        };
    }

    for (const entry of kneadEntries) {
        const port = resolveWorkletPort(entry.node.inputNode);
        if (!port) {
            continue;
        }
        port.postMessage({ type: 'update-state', clips });
        port.postMessage({ type: 'offline-clock', offsetSeconds: clockOffsetSeconds });
    }
}
