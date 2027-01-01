import { isNativeProgrammeOutputOwned } from '#/modules/AudioEngine/useCases';
import { getClipAutomationMoveState } from '#/modules/Automation/useCases';
import { readMusicalPositionAtBeat } from '#/modules/Transport/stores';
import { createHandler } from '#/utils/createHandler';

import { type ClipMoveActionSnapshot } from '../../events/arrangementClipAppActions';
import { moveClip } from '../../useCases/clip/moveClip';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';

import { nativeClipMoveEffect } from './nativeClipMoveEffect';
import { isMoveClipSessionEntry } from './validateClipPlacementSessionEntries';

function moveState(
    trackId: string,
    startBeat: number,
    endBeat: number,
    automationLanes: ClipMoveActionSnapshot['automationLanes'],
    slot?: Pick<ClipMoveActionSnapshot, 'clipIndex' | 'beforeClipId' | 'afterClipId'>
): ClipMoveActionSnapshot {
    return { trackId, startBeat, endBeat, automationLanes, ...slot };
}

function captureSlot(clips: readonly { id: string }[], index: number) {
    const slot: { clipIndex: number; beforeClipId?: string; afterClipId?: string } = { clipIndex: index };
    if (index > 0) {
        slot.beforeClipId = clips[index - 1]!.id;
    }
    if (index < clips.length) {
        slot.afterClipId = clips[index]!.id;
    }
    return slot;
}

function placementsMatch(left: ClipMoveActionSnapshot, right: ClipMoveActionSnapshot): boolean {
    return (
        left.trackId === right.trackId &&
        Object.is(left.startBeat, right.startBeat) &&
        Object.is(left.endBeat, right.endBeat)
    );
}

export const handleMoveClip = createHandler<'moveClip'>({
    validateSessionEntry: isMoveClipSessionEntry,
    execute: (action) => {
        let afterCommit: (() => void) | undefined;
        if (isNativeProgrammeOutputOwned()) {
            const source = getTrackStoreState()?.tracks.find((track) =>
                track.clips.some((clip) => clip.id === action.payload.clipId)
            );
            const clip = source?.clips.find((candidate) => candidate.id === action.payload.clipId);
            if (clip?.type === 'audio' && source) {
                afterCommit = nativeClipMoveEffect({
                    clipId: clip.id,
                    sourceTrackId: source.id,
                    targetTrackId: action.payload.trackId,
                    expectedStartBeat: action.payload.startBeat,
                    expectedEndBeat: action.payload.startBeat + (clip.endBeat - clip.startBeat),
                });
            }
        }
        if (!moveClip(action.payload.clipId, action.payload.trackId, action.payload.startBeat)) {
            return { status: 'no-write' };
        }
        if (afterCommit) {
            return { status: 'written', afterCommit, afterAmbiguousCommit: afterCommit };
        }
        return { status: 'written' };
    },
    describe: (action) => {
        const state = getTrackStoreState();
        const track = state?.tracks.find((candidate) =>
            candidate.clips.some((clip) => clip.id === action.payload.clipId)
        );
        const clip = track?.clips.find((candidate) => candidate.id === action.payload.clipId);
        const targetTrack = state?.tracks.find((candidate) => candidate.id === action.payload.trackId);
        const position = readMusicalPositionAtBeat({ beat: action.payload.startBeat });
        if (!track || !clip) {
            return {
                label: targetTrack
                    ? `Move clip to track "${targetTrack.name}" at ${position}`
                    : `Move clip at ${position}`,
                inverseAction: null,
            };
        }
        const beatDelta = action.payload.startBeat - clip.startBeat;
        const automation = getClipAutomationMoveState({
            clipId: clip.id,
            targetTrackId: action.payload.trackId,
            beatDelta,
        });
        let targetSlot: ReturnType<typeof captureSlot> | undefined;
        if (track.id !== action.payload.trackId && targetTrack) {
            targetSlot = captureSlot(targetTrack.clips, targetTrack.clips.length);
        }
        const sourceIndex = track.clips.findIndex((candidate) => candidate.id === clip.id);
        let sourceSlot: ReturnType<typeof captureSlot> | undefined;
        if (targetSlot) {
            sourceSlot = captureSlot(
                track.clips.filter((candidate) => candidate.id !== clip.id),
                sourceIndex
            );
        }
        const previous = moveState(track.id, clip.startBeat, clip.endBeat, automation.previous, sourceSlot);
        const next = moveState(
            action.payload.trackId,
            action.payload.startBeat,
            action.payload.startBeat + (clip.endBeat - clip.startBeat),
            automation.next,
            targetSlot
        );
        return {
            label: targetTrack
                ? `Move clip "${clip.name}" to track "${targetTrack.name}" at ${position}`
                : `Move clip "${clip.name}" at ${position}`,
            inverseAction: {
                type: 'restoreClipPlacement',
                payload: { clipId: clip.id, expected: next, replacement: previous },
            },
            redoAction: {
                type: 'restoreClipPlacement',
                payload: { clipId: clip.id, expected: previous, replacement: next },
            },
        };
    },
    isNoop: (action) => {
        const state = getTrackStoreState();
        const track = state?.tracks.find((candidate) =>
            candidate.clips.some((clip) => clip.id === action.payload.clipId)
        );
        const clip = track?.clips.find((candidate) => candidate.id === action.payload.clipId);
        if (!track || !clip) {
            return false;
        }
        const current = moveState(track.id, clip.startBeat, clip.endBeat, []);
        const next = moveState(
            action.payload.trackId,
            action.payload.startBeat,
            action.payload.startBeat + (clip.endBeat - clip.startBeat),
            []
        );
        return placementsMatch(current, next);
    },
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: true,
});
