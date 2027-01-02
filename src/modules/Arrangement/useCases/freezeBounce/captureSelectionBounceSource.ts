import { captureOfflineRenderProjectSource, hasPadOutputHost } from '#/modules/AudioEngine/useCases';
import {
    captureProjectRootIdentity,
    DOC_PREFIX_ROOT,
    getCrdtDoc,
    projectRevisionMatchesLiveWithinProjection,
    settlePendingProjectWritesAndCaptureRevision,
} from '#/modules/CrdtDocument/useCases';
import { getMidiStoreState } from '#/modules/MIDI/useCases';
import { DEFAULT_TEMPO_BPM, readBeatAtSamples, readSecondsAtBeat, readTempoAtBeat } from '#/modules/Transport/stores';
import { type HandlerCommitValidation } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

import { type Track } from '../../models/Track';
import { takeLaneStore } from '../../stores/takeLaneStore';
import { selectOfflineRenderSubgraph } from '../selectOfflineRenderSubgraph';

import { BOUNCE_OUTPUT_MISMATCH_PREFIX, BOUNCE_SOURCE_CHANGED_REASON } from './bounceAuthorityConstants';
import { captureBounceSourceWitnessFacts } from './bounceSourceWitnessFacts';
import { selectionBounceSourceProjection } from './selectionBounceSourceProjection';

function captureSourceTimeline(project: ReturnType<typeof captureOfflineRenderProjectSource>) {
    const clock = {
        tempo: project.transport?.tempo ?? DEFAULT_TEMPO_BPM,
        changes: structuredClone(project.tempoMap?.changes ?? []),
    };
    return {
        secondsAtBeat: (beat: number) => readSecondsAtBeat({ beat, clock }),
        tempoAtBeat: (beat: number) => readTempoAtBeat({ beat, clock }),
        beatAtSeconds: (seconds: number) => readBeatAtSamples({ samples: seconds, sampleRate: 1, clock }),
    };
}

/** Authenticates published project/source and decoded material. Live device previews remain #6305. */
export function captureSelectionBounceSource(track: Track, signal?: AbortSignal) {
    const revision = settlePendingProjectWritesAndCaptureRevision();
    const root = getCrdtDoc(DOC_PREFIX_ROOT);
    if (!root) {
        return null;
    }
    const rootIdentity = captureProjectRootIdentity();
    const project = captureOfflineRenderProjectSource();
    const tracks = project.tracks?.tracks ?? [];
    const sampledTrack = tracks.find((row) => row.id === track.id);
    if (!sampledTrack) {
        return null;
    }
    const { renderTracks } = selectOfflineRenderSubgraph({
        targetTrack: sampledTrack,
        allTracks: tracks,
        sidechainRoutes: project.sidechainRoutes,
        includeSendReturns: false,
    });
    const toasterIds = new Set(renderTracks.filter((row) => hasPadOutputHost(row.devices)).map((row) => row.id));
    const sourceTracks = tracks.filter(
        (row) => renderTracks.includes(row) || (row.parentId !== null && toasterIds.has(row.parentId))
    );
    const trackIds = new Set(sourceTracks.map((row) => row.id));
    const { clipIds, runtimeMatches: checkRuntime } = captureBounceSourceWitnessFacts({
        tracks,
        renderTracks,
        sourceTracks,
        takeLanes: project.takeLanes,
    });
    const projectSource = selectionBounceSourceProjection(trackIds, clipIds);
    const expectedSource = projectSource(root);
    function runtimeMatches(): boolean {
        return checkRuntime(captureOfflineRenderProjectSource().tracks?.tracks ?? []);
    }
    function matches(): boolean {
        const current = getCrdtDoc(DOC_PREFIX_ROOT);
        return (
            !signal?.aborted &&
            captureProjectRootIdentity() === rootIdentity &&
            current !== undefined &&
            valuesEqual(projectSource(current), expectedSource) &&
            projectRevisionMatchesLiveWithinProjection(revision, projectSource) &&
            runtimeMatches()
        );
    }
    const timeline = captureSourceTimeline(project);
    return {
        matches,
        track: sampledTrack,
        timeline,
        commitValidation(replacementTracks: Track[]): HandlerCommitValidation {
            const replacementMidi = getMidiStoreState();
            const replacementTakeLanes = takeLaneStore.value;
            const afterClipIds = new Set([
                ...clipIds,
                ...replacementTracks
                    .filter((row) => trackIds.has(row.id))
                    .flatMap((row) => row.clips.map((clip) => clip.id)),
            ]);
            const projectAfter = selectionBounceSourceProjection(trackIds, afterClipIds);
            const expectedAfter = projectAfter({
                ...root,
                tracks: { tracks: replacementTracks },
                midi: valuesEqual(replacementMidi, project.midi) ? root.midi : replacementMidi,
                takeLanes: valuesEqual(replacementTakeLanes, project.takeLanes) ? root.takeLanes : replacementTakeLanes,
            });
            return {
                documentId: DOC_PREFIX_ROOT,
                beforeCommit: () => (matches() ? null : BOUNCE_SOURCE_CHANGED_REASON),
                beforeMutation: (document) =>
                    !signal?.aborted &&
                    captureProjectRootIdentity() === rootIdentity &&
                    valuesEqual(projectSource(document), expectedSource) &&
                    runtimeMatches()
                        ? null
                        : BOUNCE_SOURCE_CHANGED_REASON,
                validateDocument: (document) => {
                    const actual = projectAfter(document);
                    const changed = Object.keys(expectedAfter).filter(
                        (key) => !valuesEqual(actual[key], expectedAfter[key])
                    );
                    return changed.length === 0 ? null : `${BOUNCE_OUTPUT_MISMATCH_PREFIX}${changed.join(', ')}`;
                },
                release: () => undefined,
            };
        },
    };
}
