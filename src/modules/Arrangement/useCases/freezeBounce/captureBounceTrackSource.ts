import { audioBufferCache } from '#/modules/AudioEngine/stores';
import {
    captureOfflineRenderProjectSource,
    captureOfflineRenderRuntimeInput,
    captureOfflineRenderSessionSource,
    getAudioContext,
    hasPadOutputHost,
} from '#/modules/AudioEngine/useCases';
import { getAutomationLanes } from '#/modules/Automation/useCases';
import {
    captureProjectRootIdentity,
    getCrdtDoc,
    projectRevisionMatchesLiveWithinProjection,
    settlePendingProjectWritesAndCaptureRevision,
} from '#/modules/CrdtDocument/useCases';
import { arrangementStore, projectStore } from '#/modules/Project/stores';
import { type HandlerCommitValidation } from '#/utils/handlerContract';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { type Track } from '../../models/Track';
import { getTrackEligibility } from '../../stores/trackEligibility';
import { encodeTracksForCrdt, trackStore } from '../../stores/trackStore';
import { selectOfflineRenderSubgraph } from '../selectOfflineRenderSubgraph';
import { collectTracksClipBufferIds } from '../timeOperations/collectTracksClipBufferIds';

import { selectionBounceSourceProjection } from './selectionBounceSourceProjection';

const SOURCE_CHANGED = 'Bounce source changed while rendering';

type ProjectSource = ReturnType<typeof captureOfflineRenderProjectSource>;
type SessionSource = ReturnType<typeof captureOfflineRenderSessionSource>;
type SourceProjection = ReturnType<typeof selectionBounceSourceProjection>;

type CaptureBounceTrackSourceInput = {
    trackId: string;
    includeSends: boolean;
    signal?: AbortSignal;
    withinOpenTransaction?: boolean;
};

export type BounceTrackCommitValidationInput = {
    replacementTracks: Track[];
    addedTrackId?: string;
    addedClipId: string;
    retiredAutomationLaneIds?: readonly string[];
};

export type BounceTrackSource = {
    readonly track: Track;
    readonly isCurrentProject: () => boolean;
    readonly matches: () => boolean;
    readonly commitValidation: (input: BounceTrackCommitValidationInput) => HandlerCommitValidation | undefined;
};

function captureRuntimeFacts(
    currentTracks: readonly Track[],
    renderTracks: readonly Track[],
    project: ProjectSource,
    session: SessionSource
) {
    const runtime = captureOfflineRenderRuntimeInput(currentTracks);
    const renderDeviceIds = new Set(renderTracks.flatMap((row) => row.devices.map((device) => device.id)));
    return {
        sampleRate: getAudioContext().sampleRate,
        scheduleGrainMs: project.transport?.scheduleGrainMs,
        latency: [...runtime.deviceLatencyMs],
        calibration: Array.from(runtime.calibrationByDevice).filter(([id]) => renderDeviceIds.has(id)),
        loadedPlugins: [...runtime.loadedExternalInstanceIds].toSorted(),
        externalParameters: runtime.externalPluginParameters,
        modulators: session.modulators,
    };
}

function selectSourceSubgraph(sampledTrack: Track, project: ProjectSource, includeSends: boolean) {
    const tracks = project.tracks?.tracks ?? [];
    const { renderTracks } = selectOfflineRenderSubgraph({
        targetTrack: sampledTrack,
        allTracks: tracks,
        sidechainRoutes: project.sidechainRoutes,
        includeSendReturns: includeSends,
    });
    const toasterIds = new Set(renderTracks.filter((row) => hasPadOutputHost(row.devices)).map((row) => row.id));
    const sourceTracks = tracks.filter(
        (row) => renderTracks.includes(row) || (row.parentId !== null && toasterIds.has(row.parentId))
    );
    return {
        tracks,
        renderTracks,
        sourceTracks,
        trackIds: new Set(sourceTracks.map((row) => row.id)),
        clipIds: collectSourceClipIds(sourceTracks, project.takeLanes),
    };
}

function captureMaterialFacts(sourceTracks: Track[]) {
    const bufferIds = new Set(collectTracksClipBufferIds(sourceTracks));
    for (const row of sourceTracks) {
        if (row.freezeState.status === 'frozen' && row.freezeState.frozenBufferId) {
            bufferIds.add(row.freezeState.frozenBufferId);
        }
    }
    return Array.from(bufferIds, (id) => {
        const buffer = audioBufferCache.get(id);
        return {
            id,
            buffer,
            publication: buffer ? audioBufferCache.readRuntimeMaterialPublication(id, buffer) : undefined,
        };
    });
}

function collectSourceClipIds(sourceTracks: Track[], lanes: ProjectSource['takeLanes']): Set<string> {
    const clipIds = new Set(sourceTracks.flatMap((row) => row.clips.map((clip) => clip.id)));
    for (const lane of lanes?.lanes ?? []) {
        if (sourceTracks.some((row) => row.id === lane.trackId)) {
            for (const take of lane.takes) {
                clipIds.add(take.clipId);
            }
        }
    }
    return clipIds;
}

function buildLiveSourceDocument(project: ProjectSource, session: SessionSource): Readonly<Record<string, unknown>> {
    return {
        tracks: project.tracks ? { ...project.tracks, tracks: encodeTracksForCrdt(project.tracks.tracks) } : null,
        midi: project.midi,
        transport: project.transport,
        tempoMap: project.tempoMap,
        timeSignatureMap: project.timeSignatureMap,
        automation: { lanes: getAutomationLanes() },
        takeLanes: project.takeLanes,
        gainEnvelopes: { envelopes: project.gainEnvelopes },
        sidechainRoutes: project.sidechainRoutes,
        vcaGroups: project.vcaGroups,
        adjustmentLayers: session.adjustmentLayers,
        modulation: { modulators: session.modulators },
        grooveTemplates: project.grooveTemplates,
        chordTrack: project.chordTrack,
        yeast: project.yeastProcessorsByDevice,
        projectMeta: { createdAt: projectStore.value?.createdAt },
        arrangements: { activeArrangementId: arrangementStore.value?.activeArrangementId },
    };
}

function isTargetTrackBounceable(trackId: string): boolean {
    const current = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
    return current !== undefined && current.clips.length > 0 && getTrackEligibility(current.kind).acceptsBounce;
}

function resolveExpectedAutomationAfter(
    rootAutomation: unknown,
    retiredLaneIds: readonly string[] | undefined
): unknown {
    if (!retiredLaneIds || retiredLaneIds.length === 0) {
        return rootAutomation;
    }
    if (!isRecord(rootAutomation) || !Array.isArray(rootAutomation.lanes)) {
        return rootAutomation;
    }
    const retired = new Set(retiredLaneIds);
    return {
        ...rootAutomation,
        lanes: rootAutomation.lanes.filter(
            (lane: unknown) => !isRecord(lane) || typeof lane.id !== 'string' || !retired.has(lane.id)
        ),
    };
}

function isTrackArray(value: unknown): value is readonly Track[] {
    return (
        Array.isArray(value) &&
        value.every((entry) => isRecord(entry) && typeof entry.id === 'string' && Array.isArray(entry.devices))
    );
}

function readDocumentTracks(document: Readonly<Record<string, unknown>>): readonly Track[] {
    const tracksSlot = document.tracks;
    if (isRecord(tracksSlot) && isTrackArray(tracksSlot.tracks)) {
        return tracksSlot.tracks;
    }
    return [];
}

type BuildCommitValidationInput = {
    root: Readonly<Record<string, unknown>>;
    rootIdentity: string;
    trackIds: ReadonlySet<string>;
    clipIds: ReadonlySet<string>;
    projectSource: SourceProjection;
    expectedDocSource: Record<string, unknown>;
    signal?: AbortSignal;
    commitMatches: () => boolean;
    runtimeMatches: (tracksOverride?: readonly Track[]) => boolean;
    outcome: BounceTrackCommitValidationInput;
};

function buildCommitValidation({
    root,
    rootIdentity,
    trackIds,
    clipIds,
    projectSource,
    expectedDocSource,
    signal,
    commitMatches,
    runtimeMatches,
    outcome,
}: BuildCommitValidationInput): HandlerCommitValidation {
    const afterTrackIds = new Set(trackIds);
    if (outcome.addedTrackId) {
        afterTrackIds.add(outcome.addedTrackId);
    }
    const afterClipIds = new Set(clipIds);
    afterClipIds.add(outcome.addedClipId);
    const projectAfter = selectionBounceSourceProjection(afterTrackIds, afterClipIds);
    const expectedAfter = projectAfter({
        ...root,
        tracks: { tracks: encodeTracksForCrdt(outcome.replacementTracks) },
        automation: resolveExpectedAutomationAfter(root.automation, outcome.retiredAutomationLaneIds),
    });
    return {
        documentId: 'root',
        beforeCommit: () => (commitMatches() ? null : SOURCE_CHANGED),
        beforeMutation: (document) =>
            !signal?.aborted &&
            captureProjectRootIdentity() === rootIdentity &&
            valuesEqual(projectSource(document), expectedDocSource) &&
            runtimeMatches(readDocumentTracks(document))
                ? null
                : SOURCE_CHANGED,
        validateDocument: (document) => {
            const actual = projectAfter(document);
            const changed = Object.keys(expectedAfter).filter((key) => !valuesEqual(actual[key], expectedAfter[key]));
            return changed.length === 0
                ? null
                : `Bounce output differs from its captured publication: ${changed.join(', ')}`;
        },
        release: () => undefined,
    };
}

type CapturedBounceWitness = {
    trackId: string;
    sampledTrack: Track;
    signal?: AbortSignal;
    rootIdentity: string;
    projectCreatedAt: number | undefined;
    activeArrangementId: string | undefined;
    revision: string | null;
    root: Readonly<Record<string, unknown>> | undefined;
    renderTracks: readonly Track[];
    trackIds: ReadonlySet<string>;
    clipIds: ReadonlySet<string>;
    projectSource: SourceProjection;
    expectedLiveSource: Record<string, unknown>;
    expectedDocSource: Record<string, unknown> | null;
    runtime: ReturnType<typeof captureRuntimeFacts>;
    materials: ReturnType<typeof captureMaterialFacts>;
};

function matchesCapturedMaterials(materials: ReturnType<typeof captureMaterialFacts>): boolean {
    return materials.every(
        ({ id, buffer, publication }) =>
            audioBufferCache.get(id) === buffer &&
            (!buffer || audioBufferCache.readRuntimeMaterialPublication(id, buffer) === publication)
    );
}

function captureRootRevisionWitness(withinOpenTransaction: boolean): {
    revision: string | null;
    root: Readonly<Record<string, unknown>> | undefined;
} {
    if (withinOpenTransaction || getCrdtDoc('root') === undefined) {
        return { revision: null, root: undefined };
    }
    return {
        revision: settlePendingProjectWritesAndCaptureRevision(),
        root: getCrdtDoc('root'),
    };
}

function createBounceTrackSource(witness: CapturedBounceWitness): BounceTrackSource {
    function isCurrentProject(): boolean {
        return (
            !witness.signal?.aborted &&
            captureProjectRootIdentity() === witness.rootIdentity &&
            projectStore.value?.createdAt === witness.projectCreatedAt &&
            arrangementStore.value?.activeArrangementId === witness.activeArrangementId
        );
    }

    function runtimeMatches(tracksOverride?: readonly Track[]): boolean {
        const currentProject = captureOfflineRenderProjectSource();
        const currentSession = captureOfflineRenderSessionSource();
        const currentTracks = tracksOverride ?? currentProject.tracks?.tracks ?? [];
        const currentRuntime = captureRuntimeFacts(currentTracks, witness.renderTracks, currentProject, currentSession);
        return valuesEqual(currentRuntime, witness.runtime) && matchesCapturedMaterials(witness.materials);
    }

    function documentMatches(): boolean {
        if (!witness.expectedDocSource || witness.revision === null) {
            return true;
        }
        const currentRoot = getCrdtDoc('root');
        return (
            currentRoot !== undefined &&
            valuesEqual(witness.projectSource(currentRoot), witness.expectedDocSource) &&
            projectRevisionMatchesLiveWithinProjection(witness.revision, witness.projectSource)
        );
    }

    function commitMatches(): boolean {
        if (!isCurrentProject() || !witness.expectedDocSource || witness.revision === null) {
            return false;
        }
        const currentRoot = getCrdtDoc('root');
        return (
            currentRoot !== undefined &&
            valuesEqual(witness.projectSource(currentRoot), witness.expectedDocSource) &&
            projectRevisionMatchesLiveWithinProjection(witness.revision, witness.projectSource) &&
            runtimeMatches(readDocumentTracks(currentRoot))
        );
    }

    function matches(): boolean {
        if (!isCurrentProject() || !isTargetTrackBounceable(witness.trackId)) {
            return false;
        }
        const currentProject = captureOfflineRenderProjectSource();
        const currentSession = captureOfflineRenderSessionSource();
        const liveDocument = buildLiveSourceDocument(currentProject, currentSession);
        return (
            valuesEqual(witness.projectSource(liveDocument), witness.expectedLiveSource) &&
            documentMatches() &&
            runtimeMatches()
        );
    }

    return {
        track: witness.sampledTrack,
        isCurrentProject,
        matches,
        commitValidation(outcome) {
            if (!witness.root || !witness.expectedDocSource) {
                return undefined;
            }
            return buildCommitValidation({
                root: witness.root,
                rootIdentity: witness.rootIdentity,
                trackIds: witness.trackIds,
                clipIds: witness.clipIds,
                projectSource: witness.projectSource,
                expectedDocSource: witness.expectedDocSource,
                signal: witness.signal,
                commitMatches,
                runtimeMatches,
                outcome,
            });
        },
    };
}

/**
 * Captures project/arrangement identity, target subgraph projection, decoded audio material,
 * and (when outside a caller-owned multi-step transaction with an active CRDT root) the
 * root document revision so `bounceTrack` refuses to commit across project switches,
 * track deletion, or concurrent source edits.
 */
export function captureBounceTrackSource({
    trackId,
    includeSends,
    signal,
    withinOpenTransaction = false,
}: CaptureBounceTrackSourceInput): BounceTrackSource | null {
    const { revision, root } = captureRootRevisionWitness(withinOpenTransaction);
    const project = captureOfflineRenderProjectSource();
    const session = captureOfflineRenderSessionSource();
    const sampledTrack = (project.tracks?.tracks ?? []).find((row) => row.id === trackId);
    if (!sampledTrack || sampledTrack.clips.length === 0 || !getTrackEligibility(sampledTrack.kind).acceptsBounce) {
        return null;
    }

    const { tracks, renderTracks, sourceTracks, trackIds, clipIds } = selectSourceSubgraph(
        sampledTrack,
        project,
        includeSends
    );
    const projectSource = selectionBounceSourceProjection(trackIds, clipIds);
    return createBounceTrackSource({
        trackId,
        sampledTrack,
        signal,
        rootIdentity: captureProjectRootIdentity(),
        projectCreatedAt: projectStore.value?.createdAt,
        activeArrangementId: arrangementStore.value?.activeArrangementId,
        revision,
        root,
        renderTracks,
        trackIds,
        clipIds,
        projectSource,
        expectedLiveSource: projectSource(buildLiveSourceDocument(project, session)),
        expectedDocSource: root ? projectSource(root) : null,
        runtime: captureRuntimeFacts(tracks, renderTracks, project, session),
        materials: captureMaterialFacts(sourceTracks),
    });
}
