import { getObjectId } from '@automerge/automerge';

import { captureAutomergeStorageTransactionScope } from '#/infra/store/storage/createAutomergeStorage';
import { cacheAudioBuffer } from '#/modules/AudioEngine/useCases';
import { captureProjectRootIdentity, DOC_PREFIX_ROOT, getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { getMidiStoreState, removeMidiClipData, splitMidiNotesAtBeat } from '#/modules/MIDI/useCases';
import { continuesLoopingMidiPhase, loopingMidiLengthEntry, midiFragmentWindowEntry } from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';
import { type HandlerCommitValidation } from '#/utils/handlerContract';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { isRecord } from '#/utils/structuralEquality';

import { type TempoTimeline } from '../../models/TempoTimeline';
import { type Clip } from '../../models/Track';
import { resolveEligibleClipWriteTarget } from '../../stores/resolveEligibleClipWriteTarget';
import { trackStore } from '../../stores/trackStore';
import { audioSourceAtBeat } from '../clipEditing/audioSourceAtBeat';
import { collectTracksClipBufferIds } from '../timeOperations/collectTracksClipBufferIds';

import { BOUNCE_SOURCE_CHANGED_MESSAGE } from './bounceAuthorityConstants';
import { captureSelectionBounceSource } from './captureSelectionBounceSource';
import { detectSilentBake } from './detectSilentBake';
import { renderTrackOffline, type RenderScheduleTally } from './renderOffline';
import {
    type MidiClipDataSnapshot,
    pushSelectionBounceUndo,
    type SelectionBounceRawAuthority,
} from './selectionBounceUndo';

function captureMidiClipData(clipId: string): MidiClipDataSnapshot {
    const state = getMidiStoreState();
    const notes = state?.notesByClipId[clipId];
    const controlChanges = state?.ccByClipId[clipId];
    const pitchBends = state?.pitchBendByClipId[clipId];
    return {
        notes: notes ? structuredClone(notes) : null,
        controlChanges: controlChanges ? structuredClone(controlChanges) : null,
        pitchBends: pitchBends ? structuredClone(pitchBends) : null,
    };
}

function readObjectIdString(value: unknown): string | null {
    if (typeof value !== 'object' || value === null) {
        return null;
    }
    const objectId = getObjectId(value);
    return typeof objectId === 'string' && objectId.length > 0 ? objectId : null;
}

function captureBeforeRawAuthority(
    trackId: string,
    beforeOwnedClips: readonly Clip[],
    sourceMidiClipIds: readonly string[],
    hasMidiChanges: boolean
): SelectionBounceRawAuthority {
    const empty: SelectionBounceRawAuthority = {
        trackObjectId: null,
        beforeClipObjectIds: new Map(),
        beforeMidiObjectIds: new Map(),
    };
    const rawDoc = getCrdtDoc<unknown>(DOC_PREFIX_ROOT);
    if (!isRecord(rawDoc) || !isRecord(rawDoc.tracks) || !Array.isArray(rawDoc.tracks.tracks)) {
        return empty;
    }
    const matchingTracks = rawDoc.tracks.tracks.filter(
        (candidate): candidate is Record<string, unknown> => isRecord(candidate) && candidate.id === trackId
    );
    if (matchingTracks.length !== 1) {
        return empty;
    }
    const rawTrack = matchingTracks[0]!;
    const trackObjectId = readObjectIdString(rawTrack);
    if (trackObjectId === null) {
        return empty;
    }
    const beforeClipObjectIds = new Map<string, string>();
    if (Array.isArray(rawTrack.clips)) {
        const ownedIds = new Set(beforeOwnedClips.map((clip) => clip.id));
        for (const rawClip of rawTrack.clips) {
            if (!isRecord(rawClip) || typeof rawClip.id !== 'string' || !ownedIds.has(rawClip.id)) {
                continue;
            }
            const clipObjectId = readObjectIdString(rawClip);
            if (clipObjectId !== null) {
                beforeClipObjectIds.set(rawClip.id, clipObjectId);
            }
        }
    }
    const beforeMidiObjectIds: SelectionBounceRawAuthority['beforeMidiObjectIds'] = new Map();
    if (hasMidiChanges && isRecord(rawDoc.midi)) {
        const rawMidi = rawDoc.midi;
        const notesByClipId = isRecord(rawMidi.notesByClipId) ? rawMidi.notesByClipId : undefined;
        const ccByClipId = isRecord(rawMidi.ccByClipId) ? rawMidi.ccByClipId : undefined;
        const pitchBendByClipId = isRecord(rawMidi.pitchBendByClipId) ? rawMidi.pitchBendByClipId : undefined;
        for (const clipId of sourceMidiClipIds) {
            beforeMidiObjectIds.set(clipId, {
                notes: Array.isArray(notesByClipId?.[clipId]) ? readObjectIdString(notesByClipId[clipId]) : null,
                cc: Array.isArray(ccByClipId?.[clipId]) ? readObjectIdString(ccByClipId[clipId]) : null,
                pitchBend: Array.isArray(pitchBendByClipId?.[clipId])
                    ? readObjectIdString(pitchBendByClipId[clipId])
                    : null,
            });
        }
    }
    return { trackObjectId, beforeClipObjectIds, beforeMidiObjectIds };
}

/** A shortened left fragment must not redefine an implicit original repeat period. */
function bouncedLeftContentEntry(clip: Clip) {
    if (clip.type === 'midi') {
        return loopingMidiLengthEntry(clip);
    }
    if (!clip.loopEnabled || clip.loopLength !== undefined) {
        return {};
    }
    const { loopLengthBeats } = projectClipLoopExpansion({
        clipDurationBeats: clip.endBeat - clip.startBeat,
        loopEnabled: true,
    });
    return { loopLength: loopLengthBeats };
}

/** A right audio fragment keeps its physical entry and the original pass/reset grid. */
function bouncedRightContentEntry(clip: Clip, endBeat: number, timeline: TempoTimeline) {
    if (clip.type === 'midi') {
        return midiFragmentWindowEntry(clip, endBeat, endBeat);
    }
    const source = audioSourceAtBeat(clip, endBeat, timeline);
    return source ? { ...source, midiOffsetBeats: 0 } : null;
}

type SelectionBounceOptions = {
    signal?: AbortSignal;
    deferUndoEntry?: (publish: () => void) => void;
    onCommitValidation?: (validation: HandlerCommitValidation) => void;
};

export async function bounceSelection(
    trackId: string,
    startBeat: number,
    endBeat: number,
    options: SelectionBounceOptions = {}
): Promise<boolean> {
    const scope = captureAutomergeStorageTransactionScope();
    // Selection bounce uses hardcoded options for now, but could be extended
    const state = trackStore.value;
    if (!state) {
        return false;
    }

    const initialTrack = state.tracks.find((time) => time.id === trackId);
    if (!initialTrack) {
        return false;
    }

    const clipsInRange = initialTrack.clips.filter(
        (context) => context.endBeat > startBeat && context.startBeat < endBeat
    );
    if (clipsInRange.length === 0) {
        return false;
    }

    const source = captureSelectionBounceSource(initialTrack, options.signal);
    if (!source) {
        return false;
    }

    const track = source.track;

    let scheduleTally: RenderScheduleTally = { scheduledNotes: 0, scheduledBuffers: [], withheldDeviceTypes: [] };
    // Same refusal channel as `bounceTrack`: the render throws rather than hand
    // back a buffer missing a device the session is sounding, and this bounce is
    // the most destructive of the bake paths — it removes MIDI data outright —
    // so the message has to reach the user before anything is written.
    let renderedBuffer: AudioBuffer | null;
    try {
        renderedBuffer = await renderTrackOffline(track, startBeat, endBeat, {
            abortSignal: options.signal,
            onScheduled: (tally) => {
                scheduleTally = tally;
            },
            cropPrintedLatency: true,
        });
    } catch (error) {
        notifyUser(error instanceof Error ? error.message : String(error), 'error');
        return false;
    }

    if (!renderedBuffer) {
        return false;
    }

    if (!source.matches()) {
        notifyUser(BOUNCE_SOURCE_CHANGED_MESSAGE, 'warning');
        return false;
    }

    // The most destructive of the four bake paths: it replaces clips *and*
    // calls `removeMidiClipData`, so the notes are gone from the MIDI store
    // outright rather than merely detached from the track. The renderer keeps
    // the original track so stateful devices receive pre-region history; its
    // tally boundary still observes only sources reaching the returned range.
    const silentBake = detectSilentBake({
        track,
        buffer: renderedBuffer,
        tally: scheduleTally,
        // Defaults: `targetMixer: 'bake'` with automation included, so the
        // track's fader and its lanes are both folded into the samples.
        bakedFaderGain: track.gain,
        bakesAutomation: true,
        operation: 'Bounce',
    });
    if (silentBake.silentBake) {
        notifyUser(silentBake.message, 'error');
        return false;
    }

    return scope(() => {
        const freshTarget = resolveEligibleClipWriteTarget({ trackId });
        if (freshTarget.status !== 'eligible') {
            return false;
        }

        const freshState = trackStore.value;
        if (!freshState) {
            return false;
        }

        const targetTrackIndex = freshState.tracks.findIndex((candidate) => candidate.id === freshTarget.trackId);
        if (targetTrackIndex === -1) {
            return false;
        }

        const targetTrack = freshState.tracks[targetTrackIndex]!;

        const rootIdentity = captureProjectRootIdentity();
        const beforeOwnedClips = structuredClone(
            targetTrack.clips.filter((clip) => clip.endBeat > startBeat && clip.startBeat < endBeat)
        );
        const beforeClipsOrder = targetTrack.clips.map((clip) => clip.id);
        const beforeOwnedClipIds = new Set(beforeOwnedClips.map((clip) => clip.id));

        // Partial overlaps are split at the selection edges so out-of-range
        // material survives (ledger M-031) — same split convention as
        // deleteTimeRange (#608). Fully-inside clips are removed with their
        // MIDI data cleaned. Notes are clip-relative, so kept parts keep their
        // alignment via media-beat partitioning below.
        const keptClips: Clip[] = [];
        const keptRightClipIds: string[] = [];
        const removedMidiClipIds: string[] = [];
        const sourceMidiClipIds: string[] = [];
        const generatedMidiClipIds: string[] = [];
        const splitOps: Array<{
            sourceClipId: string;
            newClipId: string;
            splitBeat: number;
            discardBeforeBeat?: number;
            copiesLoopMaterial: boolean;
        }> = [];

        for (const clip of targetTrack.clips) {
            if (clip.endBeat <= startBeat || clip.startBeat >= endBeat) {
                keptClips.push(clip);
                continue;
            }
            if (clip.type === 'midi') {
                sourceMidiClipIds.push(clip.id);
            }
            if (clip.startBeat >= startBeat && clip.endBeat <= endBeat) {
                // Fully inside the selection: replaced by the bounce.
                removedMidiClipIds.push(clip.id);
                continue;
            }
            const rightSource =
                clip.endBeat > endBeat ? bouncedRightContentEntry(clip, endBeat, source.timeline) : null;
            if (clip.endBeat > endBeat && rightSource === null) {
                return false;
            }
            if (clip.startBeat < startBeat && clip.endBeat > endBeat) {
                // Spans the selection: keep both outside parts.
                const rightClipId = `clip-bsel-${crypto.randomUUID().slice(0, 8)}`;
                keptRightClipIds.push(rightClipId);
                // The fragment anchor follows the basis it creates (#4988):
                // `bouncedRightContentEntry`.
                keptClips.push(
                    { ...clip, endBeat: startBeat, name: `${clip.name} (L)`, ...bouncedLeftContentEntry(clip) },
                    {
                        ...clip,
                        id: rightClipId,
                        startBeat: endBeat,
                        name: `${clip.name} (R)`,
                        audioOffsetBeats: (clip.audioOffsetBeats ?? 0) + (endBeat - clip.startBeat),
                        ...rightSource,
                    }
                );
                if (clip.type === 'midi') {
                    generatedMidiClipIds.push(rightClipId);
                    splitOps.push({
                        sourceClipId: clip.id,
                        newClipId: rightClipId,
                        splitBeat: endBeat - clip.startBeat + (clip.midiOffsetBeats ?? 0),
                        discardBeforeBeat: startBeat - clip.startBeat + (clip.midiOffsetBeats ?? 0),
                        copiesLoopMaterial: continuesLoopingMidiPhase(clip),
                    });
                }
                continue;
            }
            if (clip.startBeat < startBeat) {
                // Crosses the left edge: keep the left part; in-selection notes
                // move to a throwaway id and are removed.
                keptClips.push({ ...clip, endBeat: startBeat, ...bouncedLeftContentEntry(clip) });
                if (clip.type === 'midi') {
                    const mediaSplit = startBeat - clip.startBeat + (clip.midiOffsetBeats ?? 0);
                    const discardId = `clip-bsel-discard-${crypto.randomUUID().slice(0, 8)}`;
                    generatedMidiClipIds.push(discardId);
                    // A looping clip keeps its whole loop: the discard copy takes
                    // the rows only to be removed.
                    splitOps.push({
                        sourceClipId: clip.id,
                        newClipId: discardId,
                        splitBeat: mediaSplit,
                        discardBeforeBeat: mediaSplit,
                        copiesLoopMaterial: continuesLoopingMidiPhase(clip),
                    });
                    removedMidiClipIds.push(discardId);
                }
                continue;
            }
            // Crosses the right edge: keep the right part, re-based to endBeat on
            // a fresh id (its MIDI media starts at the split point).
            const rightClipId = `clip-bsel-${crypto.randomUUID().slice(0, 8)}`;
            keptRightClipIds.push(rightClipId);
            // Same per-basis law as the spanning fragment above (#4988).
            keptClips.push({
                ...clip,
                id: rightClipId,
                startBeat: endBeat,
                audioOffsetBeats: (clip.audioOffsetBeats ?? 0) + (endBeat - clip.startBeat),
                ...rightSource,
            });
            if (clip.type === 'midi') {
                generatedMidiClipIds.push(rightClipId);
                const mediaSplit = endBeat - clip.startBeat + (clip.midiOffsetBeats ?? 0);
                splitOps.push({
                    sourceClipId: clip.id,
                    newClipId: rightClipId,
                    splitBeat: mediaSplit,
                    discardBeforeBeat: mediaSplit,
                    copiesLoopMaterial: continuesLoopingMidiPhase(clip),
                });
                removedMidiClipIds.push(clip.id);
            }
        }

        // Freeze the MIDI data the split/remove mutations below touch, or the
        // track-only undo would permanently destroy notes (PR #621 review —
        // pre-split the op never touched midiStore). Source entries are frozen
        // before mutation; generated entries (kept right parts, throwaway
        // discards) are frozen after so redo reinstates them.
        const midiSnapshotsBefore = new Map<string, MidiClipDataSnapshot>();
        for (const clipId of sourceMidiClipIds) {
            midiSnapshotsBefore.set(clipId, captureMidiClipData(clipId));
        }

        const hasMidiChanges = sourceMidiClipIds.length > 0 || generatedMidiClipIds.length > 0;
        const rawAuthority = captureBeforeRawAuthority(
            freshTarget.trackId,
            beforeOwnedClips,
            sourceMidiClipIds,
            hasMidiChanges
        );

        const audioBufferId = `bounce-sel-${trackId}-${crypto.randomUUID()}`;

        const bouncedClip: Clip = {
            id: `bounced-sel-${crypto.randomUUID()}`,
            trackId,
            name: `${track.name} (selection bounce)`,
            startBeat,
            endBeat,
            type: 'audio',
            audioBufferId,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1.0,
            color: '',
            locked: false,
            muted: false,
        };

        const tracksAfterBounce = freshState.tracks.slice();
        tracksAfterBounce[targetTrackIndex] = {
            ...targetTrack,
            clips: [...keptClips, bouncedClip],
        };
        trackStore.set({
            ...freshState,
            tracks: tracksAfterBounce,
        });

        for (const op of splitOps) {
            splitMidiNotesAtBeat(op);
        }
        for (const clipId of removedMidiClipIds) {
            removeMidiClipData([clipId]);
        }

        const midiSnapshotsAfter = new Map<string, MidiClipDataSnapshot>();
        for (const clipId of [...sourceMidiClipIds, ...generatedMidiClipIds]) {
            midiSnapshotsAfter.set(clipId, captureMidiClipData(clipId));
        }

        const afterOwnedClipIds = new Set([...beforeOwnedClipIds, ...keptRightClipIds, bouncedClip.id]);
        const committedTargetTrack =
            trackStore.value?.tracks.find((candidate) => candidate.id === freshTarget.trackId) ??
            tracksAfterBounce[targetTrackIndex]!;
        const afterOwnedClips = structuredClone(
            committedTargetTrack.clips.filter((clip) => afterOwnedClipIds.has(clip.id))
        );
        const afterClipsOrder = committedTargetTrack.clips.map((clip) => clip.id);
        // Undo restores the pre-bounce owned clips, redo the post-bounce ones;
        // both carry clips referencing audio buffers the history must keep alive.
        const restoresBufferIds = collectTracksClipBufferIds([
            { ...targetTrack, clips: beforeOwnedClips },
            { ...targetTrack, clips: afterOwnedClips },
        ]);
        options.onCommitValidation?.(source.commitValidation(tracksAfterBounce));
        const publish = () => {
            cacheAudioBuffer({ buffer: renderedBuffer, bufferId: audioBufferId });
            pushSelectionBounceUndo({
                trackId: freshTarget.trackId,
                targetTrackKind: targetTrack.kind,
                rootIdentity,
                beforeOwnedClips,
                afterOwnedClips,
                beforeClipsOrder,
                afterClipsOrder,
                midiSnapshotsBefore,
                midiSnapshotsAfter,
                generatedMidiClipIds,
                restoresBufferIds,
                rawAuthority,
            });
        };
        if (options.deferUndoEntry) {
            options.deferUndoEntry(publish);
        } else {
            publish();
        }
        return true;
    });
}
