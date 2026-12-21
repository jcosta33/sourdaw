import { logger } from '#/infra/logger/appLogger';
import { pushUndoEntry, REDO_NOT_APPLIED } from '#/modules/Command/useCases';
import { frozenMidiTakeSourceBeat } from '#/modules/MIDI/stores';
import { prepareMidiClipFanOutState } from '#/modules/MIDI/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type ClipGlueActionSnapshot } from '../../events/arrangementClipAppActions';
import { type ResolvedClip } from '../../models/ResolvedClip';
import { type Clip, type Track } from '../../models/Track';
import { getNextClipId } from '../../repositories/clipIdCounter';
import { getTrackState } from '../../repositories/track/getTrackState';
import { readClipSatelliteEntry } from '../../stores/clipSatelliteState';
import { takeLaneStore } from '../../stores/takeLaneStore';
import { readClipScopedAutomationLanes } from '../clip/readClipScopedAutomationLanes';
import { restoreClipGlueState } from '../clipEditing/restoreClipGlueState';
import { collectAudioBufferIdFields } from '../collectAudioBufferIdFields';
import { resolveClipsWithComping } from '../resolveComping';

import { insertTakeLane } from './insertTakeLane';
import { removeTakeLane } from './removeTakeLane';
import { resolveTakeLaneIndex } from './resolveTakeLaneIndex';
import { retireLaneInsertion } from './retireLaneInsertion';
import { pushTargetedTakeLaneUndoEntry } from './takeLaneUndo';

const FLATTEN_LABEL = 'Flatten comp';

type FlattenPlan = {
    previous: ClipGlueActionSnapshot;
    next: ClipGlueActionSnapshot;
};

/**
 * One resolved fragment as a clip the store can hold: a fresh identity, every
 * placement and media field copied through, and the resolver's own vocabulary
 * (`regionStartBeat`, `regionEndBeat`, `sourceStartBeat`, `midiTakeSource`,
 * `midiTakeId`, `midiTakeRecordingPassIndex`) dropped — those are not `Clip`
 * fields, and `trackStore`'s CRDT projection strips them.
 *
 * A frozen MIDI take reads its captured rows from `sourceEntryBeat + (startBeat
 * - phaseHeadBeat)` rather than the host clip's post-split offset, so its
 * stored `midiOffsetBeats` is anchored to that exact source position.
 */
function toStoredClip(resolved: ResolvedClip): Clip {
    const {
        regionStartBeat: _regionStart,
        regionEndBeat: _regionEnd,
        sourceStartBeat: _sourceStart,
        midiTakeSource,
        midiTakeId: _midiTakeId,
        midiTakeRecordingPassIndex: _midiTakeRecordingPassIndex,
        ...clipFields
    } = resolved;
    const stored: Clip = { ...clipFields, id: getNextClipId() };
    if (midiTakeSource === undefined) {
        return stored;
    }
    const frozenOffsetBeats = frozenMidiTakeSourceBeat(midiTakeSource, resolved.startBeat);
    if (frozenOffsetBeats === 0) {
        delete stored.midiOffsetBeats;
    } else {
        stored.midiOffsetBeats = frozenOffsetBeats;
    }
    return stored;
}

function assignMidiLoopFields(
    copy: Parameters<typeof prepareMidiClipFanOutState>[0]['copies'][number],
    resolved: ResolvedClip
): void {
    if (resolved.loopEnabled !== undefined) {
        copy.loopEnabled = resolved.loopEnabled;
    }
    if (resolved.loopEnabled !== true) {
        return;
    }
    if (resolved.loopLength !== undefined && Number.isFinite(resolved.loopLength) && resolved.loopLength > 0) {
        copy.loopLength = resolved.loopLength;
    }
    if (resolved.loopOriginBeat !== undefined && Number.isFinite(resolved.loopOriginBeat)) {
        copy.loopOriginBeat = resolved.loopOriginBeat;
    }
}

function toMidiFanOutCopy(
    resolved: ResolvedClip,
    fragment: Clip
): Parameters<typeof prepareMidiClipFanOutState>[0]['copies'][number] {
    const copy: Parameters<typeof prepareMidiClipFanOutState>[0]['copies'][number] = {
        sourceClipId: resolved.id,
        targetClipId: fragment.id,
    };
    if (resolved.type !== 'midi') {
        return copy;
    }
    copy.fragmentStartBeat = resolved.startBeat;
    copy.fragmentEndBeat = resolved.endBeat;
    if (resolved.midiTakeRecordingPassIndex !== undefined) {
        copy.recordingPassIndex = resolved.midiTakeRecordingPassIndex;
    }
    if (resolved.midiTakeSource !== undefined) {
        copy.frozenSource = resolved.midiTakeSource;
    } else if (fragment.midiOffsetBeats !== undefined) {
        copy.midiOffsetBeats = fragment.midiOffsetBeats;
    }
    assignMidiLoopFields(copy, resolved);
    if (resolved.muted) {
        copy.muted = true;
    }
    return copy;
}

function hasClipSatelliteData(clipIds: readonly string[]): boolean {
    return clipIds.some((clipId) => {
        const entry = readClipSatelliteEntry(clipId);
        return entry.gainEnvelope !== null || entry.warpState !== null;
    });
}

/**
 * The clip transaction that turns the take programme into ordinary clips, or
 * `null` when the copy would not sound like what the comp plays.
 *
 * A recorded take carries no gain envelope, no warp state and no clip-scoped
 * automation, so refusing those cases costs nothing a musician can reach
 * through comping — and it keeps Flatten exact rather than silently retiring
 * satellite state that was audible a moment earlier.
 */
function planFlatten(track: Track): FlattenPlan | null {
    const programme = resolveClipsWithComping(track.id, track.clips);
    const sourceClipIds = track.clips.map((clip) => clip.id);
    if (programme.length === 0) {
        logger.warn(
            'flattenComp: the take lane resolves to no clips at all — refusing to flatten this track into silence'
        );
        return null;
    }
    if (hasClipSatelliteData(sourceClipIds)) {
        logger.warn('flattenComp: a clip on this track carries a gain envelope or warp state — refusing to flatten');
        return null;
    }
    if (readClipScopedAutomationLanes(sourceClipIds).length > 0) {
        logger.warn('flattenComp: a clip on this track carries clip-scoped automation — refusing to flatten');
        return null;
    }

    const fragmentPairs = programme.map((resolved) => ({
        resolved,
        fragment: toStoredClip(resolved),
    }));
    const fragments = fragmentPairs.map(({ fragment }) => fragment);
    const fanOut = prepareMidiClipFanOutState({
        sourceClipIds,
        // Every fragment, not just the MIDI ones: the id lists of both
        // snapshots are what names the whole affected clip set to
        // `restoreClipGlueState`, and an unnamed clip would neither be retired
        // nor guarded.
        copies: fragmentPairs.map(({ resolved, fragment }) => toMidiFanOutCopy(resolved, fragment)),
    });
    if (!fanOut) {
        logger.warn('flattenComp: this track’s MIDI data cannot be copied onto the comped fragments');
        return null;
    }

    // `restoreClipGlueState`'s freshness guard asserts "nothing lives here" for
    // the full affected set, so both sides name every source and every fragment
    // explicitly rather than only the ids that happen to carry satellites.
    const clipSatellites = [...sourceClipIds, ...fragments.map((fragment) => fragment.id)].map((clipId) => ({
        clipId,
        gainEnvelope: null,
        warpState: null,
    }));
    return {
        previous: {
            trackId: track.id,
            clips: structuredClone(track.clips),
            clipOrder: sourceClipIds,
            midi: fanOut.previous,
            clipSatellites,
            clipAutomationLanes: [],
        },
        next: {
            trackId: track.id,
            clips: fragments,
            clipOrder: fragments.map((fragment) => fragment.id),
            midi: fanOut.next,
            clipSatellites,
            clipAutomationLanes: [],
        },
    };
}

/**
 * Commit the comp: replace the track's clips with exactly the clip set the
 * comping resolver plays, and retire the take lane, under one undo entry.
 *
 * Comp state lives entirely in the take lane — `activeCompRegions` select which
 * take sounds where — so removing the lane alone made the flattened track play
 * every take at once (#3795). Materialising the resolver's own output is what
 * makes the three projections (live Web Audio, offline render, native) sound
 * the same selection before and after Flatten by construction.
 *
 * The clip half reuses glue's transaction: one guarded, reversible replacement
 * of a clip set by another, carrying the MIDI rows with it. The lane's presence
 * is sequenced around it because a take referencing an affected clip makes that
 * transaction refuse.
 */
function hasCompSelection(lane: {
    activeCompRegions: readonly unknown[];
    baseGapAudioSources?: readonly unknown[];
    takes: readonly { selected: boolean; startBeat: number; endBeat: number }[];
}): boolean {
    if (lane.activeCompRegions.length > 0 || (lane.baseGapAudioSources?.length ?? 0) > 0) {
        return true;
    }
    return lane.takes.some((take) => take.selected && take.endBeat > take.startBeat);
}

export function flattenComp(trackId: string): boolean {
    const laneState = takeLaneStore.value;
    const lane = laneState?.lanes.find((candidate) => candidate.trackId === trackId);
    if (!laneState || !lane) {
        return false;
    }
    const track = getTrackState()?.tracks.find((candidate) => candidate.id === trackId);
    if (!track) {
        return false;
    }
    const laneIndex = laneState.lanes.indexOf(lane);

    if (!hasCompSelection(lane) || track.clips.length === 0) {
        removeTakeLane(lane.id);
        // The entry captures only the removed lane (#4081): replaying a
        // whole-store snapshot on undo erased every later edit to any other lane.
        pushTargetedTakeLaneUndoEntry({ kind: 'lane-removed', label: FLATTEN_LABEL, lane, laneIndex });
        return true;
    }

    const plan = planFlatten(track);
    if (!plan) {
        return false;
    }

    removeTakeLane(lane.id);
    if (!restoreClipGlueState({ expected: plan.previous, replacement: plan.next })) {
        insertTakeLane(lane, laneIndex);
        logger.warn('flattenComp: the clip replacement was refused — the take lane is unchanged');
        return false;
    }

    // Each direction restores the clips while the lane is absent, because the
    // lane's takes reference the very clips being replaced. Either direction can
    // still be refused — a fragment edited after the flatten, an original clip
    // edited after the undo — and the lane must follow the clips: a lane whose
    // takes name clips the track does not hold is a comp no resolver can play.
    pushUndoEntry(
        FLATTEN_LABEL,
        () => {
            if (!restoreClipGlueState({ expected: plan.next, replacement: plan.previous })) {
                logger.warn(
                    'flattenComp: undoing the flatten was refused — the clips stand and the lane stays retired'
                );
                notifyUser('Failed to undo flatten comp - the clips no longer match the flattened result', 'error');
                return;
            }
            insertTakeLane(lane, laneIndex);
        },
        () => {
            // The lane this redo is about is the one the undo merged into, which the
            // captured lane's own id no longer names — `resolveTakeLaneIndex` is the same
            // resolution `insertTakeLane`'s merge uses for the undo. Presence is read
            // before the retirement for the compensation below: a refused redo may only
            // put back the lane it removed itself, and after a refused undo the lane is
            // already retired, so reinserting it there would revive takes naming the
            // retired source clips.
            const lanePresent = resolveTakeLaneIndex(takeLaneStore.value?.lanes ?? [], lane) !== -1;
            // Retire the takes the undo put back before the clip replacement runs: a take
            // naming a clip that replacement touches makes the transaction refuse, and a
            // merged take naming a source clip is exactly that. Only the insertion leaves,
            // so a projection's own takes and comps on that lane survive.
            retireLaneInsertion(lane);
            if (restoreClipGlueState({ expected: plan.previous, replacement: plan.next })) {
                return undefined;
            }
            if (lanePresent) {
                insertTakeLane(lane, laneIndex);
            }
            logger.warn('flattenComp: redoing the flatten was refused — the clips and the lane stand');
            notifyUser('Failed to redo flatten comp - the clips no longer match the flattened state', 'error');
            // This forward path is gone for good: the clips it would retire are
            // not the clips on the track. Reporting not-applied drops the entry
            // instead of pinning it at the head of `future`, where it would
            // wedge every redoable entry behind it (`splitClipWithUndo`
            // precedent).
            return REDO_NOT_APPLIED;
        },
        // Undo puts back every source clip, including takes the comp left
        // unheard, whose buffers no fragment references any more.
        { restoresBufferIds: collectAudioBufferIdFields([plan.previous, plan.next]) }
    );
    return true;
}
