import { resolveMidiOutputDestinationTrack } from '#/utils/midiOutputRouting';

import { type renderTempoTimeline } from './renderTempoTimeline';
import { resolveTrackClipsWithComping, type ResolvedClip } from './resolveTrackClipsWithComping';

import type { TakeLaneStoreState, Track } from '#/modules/Arrangement/stores';

export type OfflineRoutedClipEntry = { clip: ResolvedClip; padIndex: number; sourceTrack: Track };

function isRoutedMidiSourceForTarget(input: {
    candidate: Track;
    targetTrackId: string;
    allTracks: readonly Track[];
    excludedSourceIds?: ReadonlySet<string>;
    honorMuted: boolean;
}): boolean {
    const { candidate, targetTrackId, allTracks, excludedSourceIds, honorMuted } = input;
    if (candidate.id === targetTrackId || candidate.kind !== 'midi' || candidate.disabled) {
        return false;
    }
    if ((honorMuted && candidate.muted) || !candidate.midiOutputTrackId || excludedSourceIds?.has(candidate.id)) {
        return false;
    }
    return resolveMidiOutputDestinationTrack(allTracks, candidate)?.id === targetTrackId;
}

/** The clips of every active MIDI source that routes into `targetTrackId`, as a pad or the target's instrument. */
export function collectOfflineRoutedMidiClipsIntoTarget(input: {
    targetTrackId: string;
    padIndex: number;
    allTracks: readonly Track[];
    excludedSourceIds?: ReadonlySet<string>;
    honorMuted: boolean;
    takeLanes: TakeLaneStoreState | null | undefined;
    tempoTimeline: ReturnType<typeof renderTempoTimeline>;
    clipsToProcess: OfflineRoutedClipEntry[];
}): void {
    const {
        targetTrackId,
        padIndex,
        allTracks,
        excludedSourceIds,
        honorMuted,
        takeLanes,
        tempoTimeline,
        clipsToProcess,
    } = input;
    for (const candidate of allTracks) {
        if (!isRoutedMidiSourceForTarget({ candidate, targetTrackId, allTracks, excludedSourceIds, honorMuted })) {
            continue;
        }
        const routedClips = resolveTrackClipsWithComping(
            candidate.id,
            candidate.clips,
            takeLanes,
            tempoTimeline
        ).filter((clip) => clip.type === 'midi');
        for (const clip of routedClips) {
            clipsToProcess.push({ clip, padIndex, sourceTrack: candidate });
        }
    }
}
