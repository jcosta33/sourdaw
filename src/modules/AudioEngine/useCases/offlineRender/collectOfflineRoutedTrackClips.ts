import { resolveMidiOutputDestinationTrack } from '#/utils/midiOutputRouting';

import { readPlayedFrozenBufferId } from './readPlayedFrozenBufferId';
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
    if (
        (honorMuted && candidate.muted) ||
        !candidate.midiOutputTrackId ||
        excludedSourceIds?.has(candidate.id) ||
        readPlayedFrozenBufferId(candidate) !== null
    ) {
        return false;
    }
    return resolveMidiOutputDestinationTrack(allTracks, candidate)?.id === targetTrackId;
}

function collectRoutedMidiClipsIntoTarget(input: {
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

function collectToasterOfflineClips(input: {
    parentTrack: Track;
    allTracks: readonly Track[];
    honorMuted: boolean;
    takeLanes: TakeLaneStoreState | null | undefined;
    tempoTimeline: ReturnType<typeof renderTempoTimeline>;
    clipsToProcess: OfflineRoutedClipEntry[];
}): ReadonlySet<string> {
    const { parentTrack, allTracks, honorMuted, takeLanes, tempoTimeline, clipsToProcess } = input;
    const toasterPadChildIds = new Set<string>();
    const children = allTracks.filter((time) => time.parentId === parentTrack.id);
    for (let index = 0; index < children.length; index++) {
        const childTrack = children[index];
        if (!childTrack) {
            continue;
        }
        if (
            !(honorMuted && childTrack.muted) &&
            !childTrack.disabled &&
            readPlayedFrozenBufferId(childTrack) === null
        ) {
            const childClips = resolveTrackClipsWithComping(childTrack.id, childTrack.clips, takeLanes, tempoTimeline);
            for (const clip of childClips) {
                if (clip.type === 'midi' && childTrack.midiOutputTrackId) {
                    continue;
                }
                clipsToProcess.push({ clip, padIndex: index, sourceTrack: childTrack });
                if (clip.type === 'midi') {
                    toasterPadChildIds.add(childTrack.id);
                }
            }
            collectRoutedMidiClipsIntoTarget({
                targetTrackId: childTrack.id,
                padIndex: index,
                allTracks,
                honorMuted,
                takeLanes,
                tempoTimeline,
                clipsToProcess,
            });
        }
    }
    return toasterPadChildIds;
}

export function collectOfflineRoutedTrackClips(input: {
    track: Track;
    isToaster: boolean;
    allTracks: readonly Track[] | undefined;
    honorMuted: boolean;
    takeLanes: TakeLaneStoreState | null | undefined;
    tempoTimeline: ReturnType<typeof renderTempoTimeline>;
    clipsToProcess: OfflineRoutedClipEntry[];
}): ReadonlySet<string> {
    const { track, isToaster, allTracks, honorMuted, takeLanes, tempoTimeline, clipsToProcess } = input;
    let toasterPadChildIds: ReadonlySet<string> = new Set<string>();
    if (isToaster && allTracks) {
        toasterPadChildIds = collectToasterOfflineClips({
            parentTrack: track,
            allTracks,
            honorMuted,
            takeLanes,
            tempoTimeline,
            clipsToProcess,
        });
    }
    if (allTracks && !track.midiOutputTrackId) {
        collectRoutedMidiClipsIntoTarget({
            targetTrackId: track.id,
            padIndex: -1,
            allTracks,
            excludedSourceIds: toasterPadChildIds,
            honorMuted,
            takeLanes,
            tempoTimeline,
            clipsToProcess,
        });
    }
    return toasterPadChildIds;
}
