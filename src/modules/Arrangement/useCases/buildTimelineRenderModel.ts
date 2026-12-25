import { logger } from '#/infra/logger/appLogger';
import { isDrumDevice, isToasterDevice, resolveToasterPadBinding } from '#/modules/AudioEngine/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { type Preferences } from '#/modules/Preferences/stores';
import { TRACK_HEIGHT_VALUES } from '#/modules/Preferences/useCases';
import {
    DEFAULT_TEMPO_BPM,
    playheadPositionRef,
    readTempoAtBeat,
    tempoMapStore,
    timeSignatureMapStore,
    transportStore,
} from '#/modules/Transport/stores';
import { getTimeSignatureAtBeat } from '#/modules/Transport/useCases';

import {
    type TimelineRenderModel,
    type TrackRenderModel,
    type ClipRenderModel,
    type AudioWaveformProgrammePart,
} from '../models/TimelineRenderModel';
import { getTimelineTrackHeight, getVariationLaneCount } from '../models/TimelineTrackExtent';
import { type Track } from '../models/Track';
import { getAlternativeClips } from '../models/TrackAlternativeClips';
import { activeRecordingRef } from '../stores/activeRecordingRef';
import { clipDragPreviewRef } from '../stores/clipDragPreviewRef';
import { clipSelectionStore } from '../stores/clipSelectionStore';
import { soloModeStore, type SoloModeState } from '../stores/soloModeStore';
import { takeLaneStore } from '../stores/takeLaneStore';
import { getTimelineTrackHeightMode, getTimelineTrackHeightScale } from '../stores/timelineTrackHeightPreference';
import { timelineViewStore } from '../stores/timelineViewStore';
import { trackStore } from '../stores/trackStore';
import { warpStateStore } from '../stores/warpStates';
import { getVisibleTimelineTracks } from '../transformers/getVisibleTimelineTracks';

import { applyInlineMidiNotePreview } from './applyInlineMidiNotePreview';
import { audioProgrammePart } from './audioProgrammePart';
import { captureWaveformTimeline } from './captureWaveformTimeline';
import { prepareAudioClipSlip } from './clipEditing/prepareAudioClipSlip';
import { resolveCompingProgramme } from './comping/resolveCompingProgramme';
import { projectInlineAutomationLanes } from './projectInlineAutomationLanes';
import { projectMidiNotes } from './projectMidiNotes';
import { readInlineAutomationSnapshot } from './readInlineAutomationSnapshot';
import { readLiveAudibility } from './readLiveAudibility';
import { readShowHiddenTracks } from './timelineEditing/readShowHiddenTracks';

function defaultViewportWidth(): number {
    return typeof window !== 'undefined' ? window.innerWidth : 1920;
}

// §143.1 — During recording, buildTimelineRenderModel is called on every
// rAF but only the recording clips' `endBeat` actually changes. Previously
// the whole track array was rebuilt per frame. Cache a pre-cloned overlay
// keyed on (cachedModel identity, recClips identity) so each rAF only
// mutates the endBeat field of the affected clip refs (which this module
// owns exclusively — they are never handed back to the shared cached
// model).
type OverlayClipHandle = {
    clip: { endBeat: number; startBeat: number };
    /** The cloned track whose array holds the clip. */
    track: TrackRenderModel;
    minEnd: number;
};
const recordingOverlayCache: {
    sourceModel: TimelineRenderModel | null;
    recClips: readonly string[] | null;
    tracks: TimelineRenderModel['tracks'] | null;
    handles: OverlayClipHandle[];
} = {
    sourceModel: null,
    recClips: null,
    tracks: null,
    handles: [],
};

// One-shot latch so drift between `transportStore.isRecording` and
// `activeRecordingRef` is reported once per episode instead of every
// animation frame. Reset below when the ref drains.
let recordingInvariantReported = false;

function applyRecordingOverlay(cachedModel: TimelineRenderModel, recClips: readonly string[]): TimelineRenderModel {
    const liveEnd = playheadPositionRef.current;

    if (
        recordingOverlayCache.sourceModel !== cachedModel ||
        recordingOverlayCache.recClips !== recClips ||
        recordingOverlayCache.tracks === null
    ) {
        const recIds = new Set(recClips);
        const handles: OverlayClipHandle[] = [];
        const tracks = cachedModel.tracks.map((track) => {
            let hasRecClip = false;
            for (const clip of track.clips) {
                if (recIds.has(clip.id)) {
                    hasRecClip = true;
                    break;
                }
            }
            if (!hasRecClip) {
                return track;
            }
            // Made before its clips: each handle holds the track that will hold them.
            const clonedTrack: TrackRenderModel = { ...track, clips: [] };
            clonedTrack.clips = track.clips.map((clip) => {
                if (!recIds.has(clip.id)) {
                    return clip;
                }
                const cloned = { ...clip, endBeat: Math.max(clip.startBeat, liveEnd), audioProgramme: undefined };
                handles.push({ clip: cloned, track: clonedTrack, minEnd: clip.startBeat });
                return cloned;
            });
            return clonedTrack;
        });

        recordingOverlayCache.sourceModel = cachedModel;
        recordingOverlayCache.recClips = recClips;
        recordingOverlayCache.tracks = tracks;
        recordingOverlayCache.handles = handles;
    } else {
        // Fast path: reuse the pre-cloned overlay and just nudge the
        // endBeat of the recording clips we already cloned. Safe because
        // those clip objects are owned by this cache — they were never
        // returned to the shared cachedModel.
        for (const handle of recordingOverlayCache.handles) {
            const endBeat = Math.max(handle.minEnd, liveEnd);
            if (endBeat !== handle.clip.endBeat) {
                handle.clip.endBeat = endBeat;
                // The renderers keep what they derive from a clip array for as long as it is the same one.
                handle.track.clips = handle.track.clips.slice();
            }
        }
    }

    return { ...cachedModel, tracks: recordingOverlayCache.tracks, dataDirty: true };
}

// The solo derivation is quadratic in tracks, and a scroll step rebuilds the
// model over the same track array, so its last result is kept.
const soloGateCache: {
    tracks: readonly Track[] | null;
    soloMode: SoloModeState['soloMode'] | null;
    gatedByTrackId: ReadonlyMap<string, boolean>;
} = {
    tracks: null,
    soloMode: null,
    gatedByTrackId: new Map(),
};

function readSoloGatedByTrackId(tracks: Track[], soloMode: SoloModeState['soloMode']): ReadonlyMap<string, boolean> {
    if (tracks === soloGateCache.tracks && soloMode === soloGateCache.soloMode) {
        return soloGateCache.gatedByTrackId;
    }

    soloGateCache.tracks = tracks;
    soloGateCache.soloMode = soloMode;
    if (tracks.some((track) => track.soloed)) {
        soloGateCache.gatedByTrackId = readLiveAudibility(tracks).soloGatedByTrackId;
    } else {
        soloGateCache.gatedByTrackId = new Map();
    }
    return soloGateCache.gatedByTrackId;
}

// §74.1 — Coalesce stores into memoization holder.
const renderCache: {
    model: TimelineRenderModel | null;
    track: unknown;
    view: unknown;
    midi: unknown;
    ws: unknown;
    trackHeightMode: Preferences['trackHeight'] | null;
    transport: number | null;
    timeSig: unknown;
    tempoMap: unknown;
    takeLane: unknown;
    warpStates: unknown;
    automation: unknown;
    automationSubLanes: unknown;
    showHiddenTracks: boolean | null;
    soloMode: SoloModeState['soloMode'] | null;
} = {
    model: null,
    track: null,
    view: null,
    midi: null,
    ws: null,
    trackHeightMode: null,
    transport: null,
    timeSig: null,
    tempoMap: null,
    takeLane: null,
    warpStates: null,
    automation: null,
    automationSubLanes: null,
    showHiddenTracks: null,
    soloMode: null,
};

// The cached render model consumes one render-affecting transport field
// (tempo) — the playhead is read live from playheadPositionRef and the time
// signature comes from getTimeSignatureAtBeat. Keying cache invalidation on the
// whole transport object rebuilt the entire track/clip tree whenever any
// unrelated transport field changed identity. Compare only the render-affecting
// field instead. (The store is *not* rewritten per playhead tick: only
// startPlayback, pausePlayback, stopPlayback and executePlayheadSeek write
// `playheadPosition`, and the scheduler advances the ref alone.)
function renderAffectingTransport(transport: { tempo: number } | null | undefined): number | null {
    return transport?.tempo ?? null;
}

type InlineAutomationSnapshot = ReturnType<typeof readInlineAutomationSnapshot>;

function updateRenderGeometryCache(
    takeLaneState: typeof takeLaneStore.value,
    { editing, lanes }: InlineAutomationSnapshot,
    trackHeightMode: Preferences['trackHeight'],
    showHiddenTracks: boolean
): boolean {
    const warpStatesState = warpStateStore.value;
    const automationSubLanes = editing?.automationSubLanes ?? null;
    const changed =
        takeLaneState !== renderCache.takeLane ||
        warpStatesState !== renderCache.warpStates ||
        lanes !== renderCache.automation ||
        automationSubLanes !== renderCache.automationSubLanes ||
        trackHeightMode !== renderCache.trackHeightMode ||
        showHiddenTracks !== renderCache.showHiddenTracks;
    renderCache.takeLane = takeLaneState;
    renderCache.warpStates = warpStatesState;
    renderCache.automation = lanes;
    renderCache.automationSubLanes = automationSubLanes;
    renderCache.trackHeightMode = trackHeightMode;
    renderCache.showHiddenTracks = showHiddenTracks;
    return changed;
}

export function buildTimelineRenderModel(
    inlineAutomation?: InlineAutomationSnapshot,
    trackHeightMode = getTimelineTrackHeightMode()
): TimelineRenderModel {
    const trackState = trackStore.value;
    const viewState = timelineViewStore.value;
    const transportState = transportStore.value;
    const midiState = midiStore.value;
    const ws = clipSelectionStore.value;
    const timeSigState = timeSignatureMapStore.value;
    const tempoMapState = tempoMapStore.value;
    const takeLaneState = takeLaneStore.value;
    const warpStatesState = warpStateStore.value;
    const automation = readInlineAutomationSnapshot(inlineAutomation);
    const showHiddenTracks = readShowHiddenTracks();
    const geometryChanged = updateRenderGeometryCache(takeLaneState, automation, trackHeightMode, showHiddenTracks);
    const transportTempo = renderAffectingTransport(transportState);
    const soloMode = soloModeStore.value?.soloMode ?? 'sip';

    const dataChanged =
        !renderCache.model ||
        trackState !== renderCache.track ||
        viewState !== renderCache.view ||
        midiState !== renderCache.midi ||
        ws !== renderCache.ws ||
        transportTempo !== renderCache.transport ||
        timeSigState !== renderCache.timeSig ||
        tempoMapState !== renderCache.tempoMap ||
        soloMode !== renderCache.soloMode ||
        geometryChanged;

    if (dataChanged) {
        renderCache.track = trackState;
        renderCache.view = viewState;
        renderCache.midi = midiState;
        renderCache.ws = ws;
        renderCache.transport = transportTempo;
        renderCache.timeSig = timeSigState;
        renderCache.tempoMap = tempoMapState;
        renderCache.soloMode = soloMode;

        const timeline = captureWaveformTimeline(
            transportState?.tempo ?? DEFAULT_TEMPO_BPM,
            tempoMapState?.changes ?? []
        );

        const pixelsPerBeat = viewState?.pixelsPerBeat ?? 12;
        const scrollX = viewState?.scrollX ?? 0;
        const viewportStartBeat = scrollX / pixelsPerBeat;

        const visibleTracks = getVisibleTimelineTracks(trackState?.tracks ?? [], showHiddenTracks);
        const trackHeightScale = getTimelineTrackHeightScale(trackHeightMode);
        const automationRows = projectInlineAutomationLanes(visibleTracks, automation);
        const trackHeightPreview = viewState?.trackHeightPreview;
        const soloGatedByTrackId = readSoloGatedByTrackId(trackState?.tracks ?? [], soloMode);

        const mappedTracks: TrackRenderModel[] = visibleTracks.map((track, index) => {
            const baseHeight = getTimelineTrackHeight(track, trackHeightScale, trackHeightPreview);
            const compLane = takeLaneState?.lanes.find((lane) => lane.trackId === track.id);
            const hasAudibleProgramme =
                compLane !== undefined &&
                (compLane.activeCompRegions.length > 0 || (compLane.baseGapAudioSources?.length ?? 0) > 0);
            const programmeByClip = new Map<string, AudioWaveformProgrammePart[]>();
            if (hasAudibleProgramme) {
                for (const resolved of resolveCompingProgramme(track.id, track.clips, takeLaneState, timeline)) {
                    if (resolved.type !== 'audio') {
                        continue;
                    }
                    const parts = programmeByClip.get(resolved.id) ?? [];
                    parts.push(audioProgrammePart(resolved, timeline, warpStatesState?.states[resolved.id]));
                    programmeByClip.set(resolved.id, parts);
                }
            }

            // A pad child's notes play on its parent's Toaster, whatever it holds itself.
            const playsAPad =
                track.parentId !== null && resolveToasterPadBinding(trackState?.tracks ?? [], track.id) !== undefined;
            const drumNotes =
                playsAPad || track.devices.some((device) => isDrumDevice(device.type) || isToasterDevice(device.type));
            const mappedClips: ClipRenderModel[] = track.clips.map((clip) => {
                const notes = midiState?.notesByClipId[clip.id] ?? [];
                return {
                    id: clip.id,
                    startBeat: clip.startBeat,
                    endBeat: clip.endBeat,
                    name: clip.name,
                    color: clip.color || track.color,
                    type: clip.type,
                    muted: clip.muted,
                    midiNotes: projectMidiNotes(notes),
                    drumNotes,
                    audioBufferId: clip.audioBufferId,
                    audioProgramme:
                        clip.type === 'audio' && hasAudibleProgramme ? (programmeByClip.get(clip.id) ?? []) : undefined,
                    loopEnabled: clip.loopEnabled,
                    loopLength: clip.loopLength,
                    audioOffsetBeats: clip.audioOffsetBeats,
                    audioOffsetSeconds: clip.audioOffsetSeconds,
                    audioLoopStartSeconds: clip.audioLoopStartSeconds,
                    audioLoopPassEntrySeconds: clip.audioLoopPassEntrySeconds,
                    audioLoopPassOriginBeat: clip.audioLoopPassOriginBeat,
                    loopOriginBeat: clip.loopOriginBeat,
                    clipStartTempo: timeline.tempoAtBeat(clip.startBeat),
                    midiOffsetBeats: clip.midiOffsetBeats,
                    stretchRatio: clip.stretchRatio,
                    stretchMode: clip.stretchMode,
                    warp: clip.type === 'audio' ? warpStatesState?.states[clip.id] : undefined,
                    fadeInBeats: clip.fadeInBeats,
                    fadeOutBeats: clip.fadeOutBeats,
                    fadeInStartGain: clip.fadeInStartGain,
                    fadeInEndGain: clip.fadeInEndGain,
                    fadeOutStartGain: clip.fadeOutStartGain,
                    fadeOutEndGain: clip.fadeOutEndGain,
                    generating: clip.generating,
                    isGhost: clip.isGhost,
                    isLinkedInstance: clip.isLinkedInstance || !!clip.parentClipId,
                    isInlineEditing: clip.isInlineEditing,
                };
            });

            // E1: Add ghost clips for this track
            const ghosts = (trackState?.ghostClips ?? []).filter((gain) => gain.trackId === track.id);
            for (const ghost of ghosts) {
                mappedClips.push({
                    id: ghost.id,
                    startBeat: ghost.startBeat,
                    endBeat: ghost.endBeat,
                    name: ghost.name,
                    color: ghost.color || '#3b82f6',
                    type: ghost.type,
                    muted: ghost.muted,
                    midiNotes: projectMidiNotes(midiState?.notesByClipId[ghost.id] ?? []),
                    drumNotes,
                    audioBufferId: ghost.audioBufferId,
                    loopEnabled: ghost.loopEnabled,
                    loopLength: ghost.loopLength,
                    audioOffsetBeats: ghost.audioOffsetBeats,
                    audioOffsetSeconds: ghost.audioOffsetSeconds,
                    audioLoopStartSeconds: ghost.audioLoopStartSeconds,
                    audioLoopPassEntrySeconds: ghost.audioLoopPassEntrySeconds,
                    audioLoopPassOriginBeat: ghost.audioLoopPassOriginBeat,
                    loopOriginBeat: ghost.loopOriginBeat,
                    clipStartTempo: timeline.tempoAtBeat(ghost.startBeat),
                    midiOffsetBeats: ghost.midiOffsetBeats,
                    stretchRatio: ghost.stretchRatio,
                    stretchMode: ghost.stretchMode,
                    warp: ghost.type === 'audio' ? warpStatesState?.states[ghost.id] : undefined,
                    fadeInBeats: ghost.fadeInBeats,
                    fadeOutBeats: ghost.fadeOutBeats,
                    fadeInStartGain: ghost.fadeInStartGain,
                    fadeInEndGain: ghost.fadeInEndGain,
                    fadeOutStartGain: ghost.fadeOutStartGain,
                    fadeOutEndGain: ghost.fadeOutEndGain,
                    isGhost: true,
                });
            }

            return {
                id: track.id,
                name: track.name,
                index,
                kind: track.kind,
                color: track.color,
                muted: track.muted || soloGatedByTrackId.get(track.id) === true,
                soloed: track.soloed,
                height: baseHeight,
                automationMode: track.automationMode,
                clips: mappedClips,
                automationLanes: automationRows.get(track.id),
                variationLanes:
                    getVariationLaneCount(track) > 0
                        ? track.alternatives.map((alt) => ({
                              id: alt.id,
                              name: alt.name,
                              clips: getAlternativeClips(track, alt).map((clip) => {
                                  const notes = midiState?.notesByClipId[clip.id] ?? [];
                                  return {
                                      id: clip.id,
                                      startBeat: clip.startBeat,
                                      endBeat: clip.endBeat,
                                      name: clip.name,
                                      color: clip.color || track.color,
                                      type: clip.type,
                                      muted: clip.muted,
                                      midiNotes: projectMidiNotes(notes),
                                      drumNotes,
                                      audioBufferId: clip.audioBufferId,
                                      loopEnabled: clip.loopEnabled,
                                      loopLength: clip.loopLength,
                                      audioOffsetBeats: clip.audioOffsetBeats,
                                      audioOffsetSeconds: clip.audioOffsetSeconds,
                                      audioLoopStartSeconds: clip.audioLoopStartSeconds,
                                      audioLoopPassEntrySeconds: clip.audioLoopPassEntrySeconds,
                                      audioLoopPassOriginBeat: clip.audioLoopPassOriginBeat,
                                      loopOriginBeat: clip.loopOriginBeat,
                                      clipStartTempo: timeline.tempoAtBeat(clip.startBeat),
                                      midiOffsetBeats: clip.midiOffsetBeats,
                                      stretchRatio: clip.stretchRatio,
                                      stretchMode: clip.stretchMode,
                                      warp: clip.type === 'audio' ? warpStatesState?.states[clip.id] : undefined,
                                      fadeInBeats: clip.fadeInBeats,
                                      fadeOutBeats: clip.fadeOutBeats,
                                      fadeInStartGain: clip.fadeInStartGain,
                                      fadeInEndGain: clip.fadeInEndGain,
                                      fadeOutStartGain: clip.fadeOutStartGain,
                                      fadeOutEndGain: clip.fadeOutEndGain,
                                      generating: clip.generating,
                                      isGhost: clip.isGhost,
                                      isLinkedInstance: clip.isLinkedInstance || !!clip.parentClipId,
                                      isInlineEditing: clip.isInlineEditing,
                                  };
                              }),
                          }))
                        : undefined,
            };
        });

        const trackHeight = TRACK_HEIGHT_VALUES[trackHeightMode];
        const playhead = playheadPositionRef.current;
        const { numerator, denominator } = getTimeSignatureAtBeat(playhead);

        renderCache.model = {
            dataDirty: true,
            tracks: mappedTracks,
            selectedTrackId: trackState?.selectedTrackId ?? null,
            selectedClipId: ws?.selectedClipId ?? null,
            selectedClipIds: ws?.selectedClipIds ?? [],
            playheadPosition: playhead,
            viewportStartBeat,
            viewportEndBeat: viewportStartBeat + defaultViewportWidth() / pixelsPerBeat,
            beatsPerPixel: 1 / pixelsPerBeat,
            pixelsPerBeat,
            trackHeight,
            scrollY: viewState?.scrollY ?? 0,
            tempo: transportState?.tempo ?? DEFAULT_TEMPO_BPM,
            sourceTimeline: timeline,
            timeSignatureNumerator: numerator,
            timeSignatureDenominator: denominator,
        };
    } else {
        renderCache.model!.dataDirty = false;
        const playhead = playheadPositionRef.current;
        renderCache.model!.playheadPosition = playhead;
        // Keep the playhead-dependent time signature fresh on cache hits too,
        // so crossing a time-signature change during playback still updates the
        // renderer's bar spacing without rebuilding the whole track/clip tree.
        const { numerator, denominator } = getTimeSignatureAtBeat(playhead);
        renderCache.model!.timeSignatureNumerator = numerator;
        renderCache.model!.timeSignatureDenominator = denominator;
    }

    let cachedModel = renderCache.model!;

    // Recording overlay — mutate only the recording clip's endBeat, not the whole tree.
    const recClips = activeRecordingRef.current;
    if (recClips.length > 0) {
        // Drift invariant: Transport says we are not recording but the
        // recording ref still holds clip IDs, meaning a stop path left clips
        // un-finalised. Surface once so a broken finalisation is visible
        // without spamming every rAF.
        if (transportState && transportState.isRecording === false && !recordingInvariantReported) {
            recordingInvariantReported = true;
            logger.warn(
                `[recording] drift detected — transportStore.isRecording=false but activeRecordingRef has ${recClips.length} clip(s): ${recClips.join(', ')}`
            );
        }
        return applyRecordingOverlay(cachedModel, recClips);
    }

    recordingInvariantReported = false;

    cachedModel = applyInlineMidiNotePreview(cachedModel);

    const preview = clipDragPreviewRef.current;
    if (!preview || preview.positions.size === 0) {
        return cachedModel;
    }

    // Build a clipById Map for O(1) lookup during drag preview.
    const clipById = new Map<string, ClipRenderModel>();
    for (const track of cachedModel.tracks) {
        for (const clip of track.clips) {
            clipById.set(clip.id, clip);
        }
    }

    const previewTracks = cachedModel.tracks.map((track) => {
        const clips: ClipRenderModel[] = [];
        for (const [clipId, pos] of preview.positions.entries()) {
            if (pos.trackId === track.id) {
                const base = clipById.get(clipId);
                if (base) {
                    if (pos.audioSlipOffsetBeats !== undefined) {
                        const raw = trackState?.tracks
                            .find((row) => row.id === track.id)
                            ?.clips.find((row) => row.id === clipId);
                        const timeline = captureWaveformTimeline(
                            transportState?.tempo ?? DEFAULT_TEMPO_BPM,
                            tempoMapState?.changes ?? []
                        );
                        const projected =
                            raw &&
                            prepareAudioClipSlip(
                                {
                                    clip: raw,
                                    lanes: takeLaneState?.lanes.filter((lane) => lane.trackId === track.id) ?? [],
                                },
                                pos.audioSlipOffsetBeats,
                                timeline
                            );
                        if (projected) {
                            const source = projected.clip;
                            const programme = resolveCompingProgramme(
                                track.id,
                                [source],
                                { lanes: projected.lanes },
                                timeline
                            );
                            clips.push({
                                ...base,
                                audioOffsetBeats: source.audioOffsetBeats,
                                audioOffsetSeconds: source.audioOffsetSeconds,
                                audioLoopStartSeconds: source.audioLoopStartSeconds,
                                audioLoopPassEntrySeconds: source.audioLoopPassEntrySeconds,
                                audioLoopPassOriginBeat: source.audioLoopPassOriginBeat,
                                audioProgramme: programme.map((part) =>
                                    audioProgrammePart(part, timeline, warpStatesState?.states[part.id])
                                ),
                            });
                            continue;
                        }
                    }
                    const sameDuration = Math.abs(pos.endBeat - pos.startBeat - (base.endBeat - base.startBeat)) < 1e-9;
                    const shift = sameDuration ? pos.startBeat - base.startBeat : 0;
                    const audioProgramme =
                        shift === 0
                            ? base.audioProgramme
                            : base.audioProgramme?.map((part) => ({
                                  ...part,
                                  startBeat: part.startBeat + shift,
                                  endBeat: part.endBeat + shift,
                                  audioLoopPassOriginBeat:
                                      part.audioLoopPassOriginBeat === undefined
                                          ? undefined
                                          : part.audioLoopPassOriginBeat + shift,
                                  loopOriginBeat:
                                      part.loopOriginBeat === undefined ? undefined : part.loopOriginBeat + shift,
                                  clipStartTempo: readTempoAtBeat({ beat: part.startBeat + shift }),
                              }));
                    clips.push({
                        ...base,
                        startBeat: pos.startBeat,
                        endBeat: pos.endBeat,
                        audioProgramme,
                        audioOffsetBeats: pos.audioOffsetBeats ?? base.audioOffsetBeats,
                        audioOffsetSeconds: pos.audioOffsetSeconds ?? base.audioOffsetSeconds,
                        audioLoopStartSeconds: pos.audioLoopStartSeconds ?? base.audioLoopStartSeconds,
                        audioLoopPassEntrySeconds: pos.audioLoopPassEntrySeconds ?? base.audioLoopPassEntrySeconds,
                        audioLoopPassOriginBeat: pos.audioLoopPassOriginBeat ?? base.audioLoopPassOriginBeat,
                        loopOriginBeat: pos.loopOriginBeat ?? base.loopOriginBeat,
                        loopLength: pos.loopLength ?? base.loopLength,
                        clipStartTempo: readTempoAtBeat({ beat: pos.startBeat }),
                        midiOffsetBeats: pos.midiOffsetBeats ?? base.midiOffsetBeats,
                    });
                }
            }
        }
        const still = track.clips.filter((clip) => !preview.positions.has(clip.id));
        // A track the drag does not touch keeps its array, and what the renderers derived from it.
        if (clips.length === 0 && still.length === track.clips.length) {
            return track;
        }
        if (clips.length === 0 || still.length === 0) {
            return { ...track, clips: [...clips, ...still] };
        }
        // The clips under the pointer are drawn over the others of their row.
        return { ...track, clips: [...clips, ...still], drawnClips: [...still, ...clips] };
    });

    return { ...cachedModel, tracks: previewTracks, dataDirty: true };
}
