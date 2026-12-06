import {
    getCurrentAutomergeStorageMutationOwner,
    hasForeignPendingWritesForOwner,
    hasOwnedPendingAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { reconcileCrdtSlot, type CrdtEntityIdentityByField } from '#/infra/store/storage/reconcileCrdtSlot';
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
import { valuesEqual } from '#/utils/structuralEquality';

import { type Track } from '../../models/Track';
import { takeLaneCrdtEntityIdentity } from '../../stores/takeLaneStore';
import { getTrackEligibility } from '../../stores/trackEligibility';
import {
    encodeTracksForCrdt,
    sanitizeTrackSnapshot,
    trackCrdtEntityIdentity,
    trackStore,
} from '../../stores/trackStore';
import { selectOfflineRenderSubgraph } from '../selectOfflineRenderSubgraph';
import { collectTracksClipBufferIds } from '../timeOperations/collectTracksClipBufferIds';

import { selectionBounceSourceProjection } from './selectionBounceSourceProjection';

export const BOUNCE_SOURCE_CHANGED_REASON = 'Bounce source changed while rendering';

type ProjectSource = ReturnType<typeof captureOfflineRenderProjectSource>;
type SessionSource = ReturnType<typeof captureOfflineRenderSessionSource>;
type SourceProjection = ReturnType<typeof selectionBounceSourceProjection>;
type AutomationLanes = ReturnType<typeof getAutomationLanes>;

type CaptureBounceTrackSourceInput = {
    trackId?: string;
    trackIds?: readonly string[];
    includeSends: boolean;
    signal?: AbortSignal;
    transactionScope?: <Result>(callback: () => Result) => Result;
    withinOpenTransaction?: boolean;
};

export type BounceTrackCommitValidationInput = {
    replacementTracks: Track[];
    addedTrackIds?: readonly string[];
    addedClipIds: readonly string[];
    retiredAutomationLaneIds?: readonly string[];
    replacementTakeLanes?: unknown;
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

function selectSourceSubgraph(sampledTracks: readonly Track[], project: ProjectSource, includeSends: boolean) {
    const tracks = project.tracks?.tracks ?? [];
    const renderTrackIds = new Set<string>();
    for (const sampledTrack of sampledTracks) {
        const { renderTracks } = selectOfflineRenderSubgraph({
            targetTrack: sampledTrack,
            allTracks: tracks,
            sidechainRoutes: project.sidechainRoutes,
            includeSendReturns: includeSends,
        });
        for (const row of renderTracks) {
            renderTrackIds.add(row.id);
        }
    }
    const renderTracks = tracks.filter((row) => renderTrackIds.has(row.id));
    const toasterIds = new Set(renderTracks.filter((row) => hasPadOutputHost(row.devices)).map((row) => row.id));
    const sourceTracks = tracks.filter(
        (row) => renderTrackIds.has(row.id) || (row.parentId !== null && toasterIds.has(row.parentId))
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

function buildLiveSourceDocument(
    project: ProjectSource,
    session: SessionSource,
    automationLanes: AutomationLanes = getAutomationLanes()
): Readonly<Record<string, unknown>> {
    return {
        tracks: project.tracks ? { ...project.tracks, tracks: encodeTracksForCrdt(project.tracks.tracks) } : null,
        midi: project.midi,
        transport: project.transport,
        tempoMap: project.tempoMap,
        timeSignatureMap: project.timeSignatureMap,
        automation: { lanes: automationLanes },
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

function areTargetTracksBounceable(targetTrackIds: readonly string[]): boolean {
    const liveTracks = trackStore.value?.tracks;
    if (!liveTracks) {
        return false;
    }
    return targetTrackIds.every((trackId) => {
        const current = liveTracks.find((candidate) => candidate.id === trackId);
        return current !== undefined && current.clips.length > 0 && getTrackEligibility(current.kind).acceptsBounce;
    });
}

function readDocumentTracks(document: Readonly<Record<string, unknown>>): readonly Track[] {
    return sanitizeTrackSnapshot(document.tracks).tracks;
}

function clonePlainDocumentValue(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(clonePlainDocumentValue);
    }
    if (value !== null && typeof value === 'object') {
        const result: Record<string, unknown> = {};
        for (const [key, entry] of Object.entries(value)) {
            if (entry !== undefined) {
                result[key] = clonePlainDocumentValue(entry);
            }
        }
        return result;
    }
    return value;
}

function reconcileExpectedSlot(input: {
    rawSlot: unknown;
    key: string;
    baseValue: unknown;
    value: unknown;
    identityByField?: CrdtEntityIdentityByField;
}): unknown {
    const rawCopy = input.rawSlot === undefined ? undefined : clonePlainDocumentValue(input.rawSlot);
    const presenceCopy = input.rawSlot === undefined ? undefined : clonePlainDocumentValue(input.rawSlot);
    const doc: Record<string, unknown> = rawCopy === undefined ? {} : { [input.key]: rawCopy };
    reconcileCrdtSlot({
        doc,
        key: input.key,
        baseValue: input.baseValue,
        value: clonePlainDocumentValue(input.value),
        identityByField: input.identityByField,
        documentPresence: { slot: presenceCopy },
    });
    return doc[input.key];
}

function resolveExpectedAutomationSlot(
    rawAutomation: unknown,
    initialAutomationLanes: AutomationLanes,
    retiredLaneIds: readonly string[] | undefined
): unknown {
    if (!retiredLaneIds || retiredLaneIds.length === 0) {
        return rawAutomation;
    }
    const retired = new Set(retiredLaneIds);
    return reconcileExpectedSlot({
        rawSlot: rawAutomation,
        key: 'automation',
        baseValue: { lanes: initialAutomationLanes },
        value: { lanes: initialAutomationLanes.filter((lane) => !retired.has(lane.id)) },
    });
}

function resolveExpectedTakeLanesSlot(
    rawTakeLanes: unknown,
    initialTakeLanes: ProjectSource['takeLanes'],
    replacementTakeLanes: unknown
): unknown {
    if (replacementTakeLanes === undefined) {
        return rawTakeLanes;
    }
    return reconcileExpectedSlot({
        rawSlot: rawTakeLanes,
        key: 'takeLanes',
        baseValue: initialTakeLanes,
        value: replacementTakeLanes,
        identityByField: takeLaneCrdtEntityIdentity,
    });
}

type BuildCommitValidationInput = {
    witness: CapturedBounceWitness;
    root: Readonly<Record<string, unknown>>;
    expectedDocSource: Record<string, unknown>;
    commitMatches: () => boolean;
    runtimeMatches: (tracksOverride?: readonly Track[]) => boolean;
    outcome: BounceTrackCommitValidationInput;
};

function buildOpenTransactionCommitValidation(
    input: Pick<BuildCommitValidationInput, 'witness' | 'expectedDocSource' | 'commitMatches' | 'runtimeMatches'>
): HandlerCommitValidation {
    const { witness, expectedDocSource, commitMatches, runtimeMatches } = input;
    return {
        documentId: 'root',
        beforeCommit: () => (commitMatches() ? null : BOUNCE_SOURCE_CHANGED_REASON),
        beforeMutation: (document) =>
            !witness.signal?.aborted &&
            captureProjectRootIdentity() === witness.rootIdentity &&
            valuesEqual(witness.projectSource(document), expectedDocSource) &&
            runtimeMatches(witness.initialTracks)
                ? null
                : BOUNCE_SOURCE_CHANGED_REASON,
        validateDocument: () =>
            !witness.signal?.aborted && captureProjectRootIdentity() === witness.rootIdentity
                ? null
                : BOUNCE_SOURCE_CHANGED_REASON,
        release: () => undefined,
    };
}

function buildCommitValidation(input: BuildCommitValidationInput): HandlerCommitValidation {
    const { witness, root, expectedDocSource, commitMatches, runtimeMatches, outcome } = input;
    if (witness.withinOpenTransaction) {
        return buildOpenTransactionCommitValidation(input);
    }
    const afterTrackIds = new Set(witness.trackIds);
    for (const addedTrackId of outcome.addedTrackIds ?? []) {
        afterTrackIds.add(addedTrackId);
    }
    const afterClipIds = new Set([...witness.clipIds, ...outcome.addedClipIds]);
    const projectAfter = selectionBounceSourceProjection(afterTrackIds, afterClipIds);
    const expectedAfter = projectAfter({
        ...root,
        tracks: reconcileExpectedSlot({
            rawSlot: root.tracks,
            key: 'tracks',
            baseValue: { tracks: encodeTracksForCrdt(witness.initialTracks) },
            value: { tracks: encodeTracksForCrdt(outcome.replacementTracks) },
            identityByField: trackCrdtEntityIdentity,
        }),
        automation: resolveExpectedAutomationSlot(
            root.automation,
            witness.initialAutomationLanes,
            outcome.retiredAutomationLaneIds
        ),
        takeLanes: resolveExpectedTakeLanesSlot(root.takeLanes, witness.initialTakeLanes, outcome.replacementTakeLanes),
    });
    return {
        documentId: 'root',
        beforeCommit: () => (commitMatches() ? null : BOUNCE_SOURCE_CHANGED_REASON),
        beforeMutation: (document) =>
            !witness.signal?.aborted &&
            captureProjectRootIdentity() === witness.rootIdentity &&
            valuesEqual(witness.projectSource(document), expectedDocSource) &&
            runtimeMatches(readDocumentTracks(document))
                ? null
                : BOUNCE_SOURCE_CHANGED_REASON,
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
    targetTrackIds: readonly string[];
    sampledTrack: Track;
    signal?: AbortSignal;
    commitOwner: object | undefined;
    withinOpenTransaction: boolean;
    rootIdentity: string;
    projectCreatedAt: number | undefined;
    activeArrangementId: string | undefined;
    revision: string | null;
    root: Readonly<Record<string, unknown>> | undefined;
    initialTracks: Track[];
    initialAutomationLanes: AutomationLanes;
    initialTakeLanes: ProjectSource['takeLanes'];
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

function captureRootRevisionWitness(): {
    revision: string | null;
    root: Readonly<Record<string, unknown>> | undefined;
} {
    if (getCrdtDoc('root') === undefined) {
        return { revision: null, root: undefined };
    }
    return {
        revision: settlePendingProjectWritesAndCaptureRevision(),
        root: getCrdtDoc('root'),
    };
}

function resolveSampledTargetTracks(
    requestedIds: readonly string[],
    allTracks: readonly Track[]
): readonly Track[] | null {
    if (requestedIds.length === 0) {
        return null;
    }
    const sampled: Track[] = [];
    for (const id of requestedIds) {
        const candidate = allTracks.find((row) => row.id === id);
        if (!candidate || candidate.clips.length === 0 || !getTrackEligibility(candidate.kind).acceptsBounce) {
            return null;
        }
        sampled.push(candidate);
    }
    return sampled;
}

function matchesCurrentProject(witness: CapturedBounceWitness): boolean {
    return (
        !witness.signal?.aborted &&
        captureProjectRootIdentity() === witness.rootIdentity &&
        projectStore.value?.createdAt === witness.projectCreatedAt &&
        arrangementStore.value?.activeArrangementId === witness.activeArrangementId
    );
}

function matchesCommittedRoot(witness: CapturedBounceWitness): boolean {
    if (!witness.expectedDocSource || witness.revision === null) {
        return true;
    }
    if (hasForeignPendingWritesForOwner('root', witness.commitOwner)) {
        return false;
    }
    const currentRoot = getCrdtDoc('root');
    return (
        currentRoot !== undefined &&
        valuesEqual(witness.projectSource(currentRoot), witness.expectedDocSource) &&
        projectRevisionMatchesLiveWithinProjection(witness.revision, witness.projectSource)
    );
}

function createBounceTrackSource(witness: CapturedBounceWitness): BounceTrackSource {
    function isCurrentProject(): boolean {
        return matchesCurrentProject(witness);
    }

    function runtimeMatches(tracksOverride?: readonly Track[]): boolean {
        const currentProject = captureOfflineRenderProjectSource();
        const currentSession = captureOfflineRenderSessionSource();
        const currentTracks = tracksOverride ?? currentProject.tracks?.tracks ?? [];
        const currentRuntime = captureRuntimeFacts(currentTracks, witness.renderTracks, currentProject, currentSession);
        return valuesEqual(currentRuntime, witness.runtime) && matchesCapturedMaterials(witness.materials);
    }

    function commitMatches(): boolean {
        if (!isCurrentProject() || !witness.expectedDocSource || witness.revision === null) {
            return false;
        }
        if (!matchesCommittedRoot(witness)) {
            return false;
        }
        const currentRoot = getCrdtDoc('root');
        if (currentRoot === undefined) {
            return false;
        }
        const runtimeTracks = witness.withinOpenTransaction ? witness.initialTracks : readDocumentTracks(currentRoot);
        return runtimeMatches(runtimeTracks);
    }

    function matches(): boolean {
        if (!isCurrentProject() || !areTargetTracksBounceable(witness.targetTrackIds)) {
            return false;
        }
        const currentProject = captureOfflineRenderProjectSource();
        const currentSession = captureOfflineRenderSessionSource();
        const liveDocument = buildLiveSourceDocument(currentProject, currentSession);
        return (
            valuesEqual(witness.projectSource(liveDocument), witness.expectedLiveSource) &&
            matchesCommittedRoot(witness) &&
            runtimeMatches()
        );
    }

    function commitValidation(outcome: BounceTrackCommitValidationInput): HandlerCommitValidation | undefined {
        if (!witness.root || !witness.expectedDocSource) {
            return undefined;
        }
        return buildCommitValidation({
            witness,
            root: witness.root,
            expectedDocSource: witness.expectedDocSource,
            commitMatches,
            runtimeMatches,
            outcome,
        });
    }

    return { track: witness.sampledTrack, isCurrentProject, matches, commitValidation };
}

function resolveRequestedTrackIds(
    input: Pick<CaptureBounceTrackSourceInput, 'trackId' | 'trackIds'>
): readonly string[] {
    if (input.trackIds !== undefined) {
        return input.trackIds;
    }
    return input.trackId === undefined ? [] : [input.trackId];
}

function readRootPendingFlags() {
    const commitOwner = getCurrentAutomergeStorageMutationOwner();
    return {
        commitOwner,
        hasForeignPending: hasForeignPendingWritesForOwner('root', commitOwner),
        hasOwnedPending: hasOwnedPendingAutomergeStorageWrites('root'),
    };
}

function readScopedPendingFlags(transactionScope: CaptureBounceTrackSourceInput['transactionScope']) {
    if (transactionScope) {
        return transactionScope(readRootPendingFlags);
    }
    return readRootPendingFlags();
}

function resolveTransactionCapture(input: {
    hasRoot: boolean;
    transactionScope: CaptureBounceTrackSourceInput['transactionScope'];
    withinOpenTransaction: boolean;
}): { commitOwner: object | undefined; withinOpenTransaction: boolean } | null {
    if (!input.hasRoot) {
        return { commitOwner: undefined, withinOpenTransaction: input.withinOpenTransaction };
    }
    const flags = readScopedPendingFlags(input.transactionScope);
    if (flags.hasForeignPending) {
        return null;
    }
    return {
        commitOwner: flags.commitOwner,
        withinOpenTransaction: input.withinOpenTransaction || flags.hasOwnedPending,
    };
}

/** Captures project/arrangement identity, target subgraph projection, decoded material, and CRDT revision witness. */
export function captureBounceTrackSource(input: CaptureBounceTrackSourceInput): BounceTrackSource | null {
    const { includeSends, signal, transactionScope, withinOpenTransaction = false } = input;
    if (signal?.aborted) {
        return null;
    }
    const targetTrackIds = resolveRequestedTrackIds(input);
    const { revision, root } = captureRootRevisionWitness();
    const transactionCapture = resolveTransactionCapture({
        hasRoot: root !== undefined,
        transactionScope,
        withinOpenTransaction,
    });
    if (transactionCapture === null) {
        return null;
    }
    const project = captureOfflineRenderProjectSource();
    const session = captureOfflineRenderSessionSource();
    const initialAutomationLanes = structuredClone(getAutomationLanes());
    const sampledTracks = resolveSampledTargetTracks(targetTrackIds, project.tracks?.tracks ?? []);
    if (!sampledTracks?.[0]) {
        return null;
    }
    const primaryTrack = sampledTracks[0];

    const { tracks, renderTracks, sourceTracks, trackIds, clipIds } = selectSourceSubgraph(
        sampledTracks,
        project,
        includeSends
    );
    const projectSource = selectionBounceSourceProjection(trackIds, clipIds);
    return createBounceTrackSource({
        targetTrackIds,
        sampledTrack: primaryTrack,
        signal,
        commitOwner: transactionCapture.commitOwner,
        withinOpenTransaction: transactionCapture.withinOpenTransaction,
        rootIdentity: captureProjectRootIdentity(),
        projectCreatedAt: projectStore.value?.createdAt,
        activeArrangementId: arrangementStore.value?.activeArrangementId,
        revision,
        root,
        initialTracks: structuredClone(tracks),
        initialAutomationLanes,
        initialTakeLanes: structuredClone(project.takeLanes),
        renderTracks,
        trackIds,
        clipIds,
        projectSource,
        expectedLiveSource: projectSource(buildLiveSourceDocument(project, session, initialAutomationLanes)),
        expectedDocSource: root ? projectSource(root) : null,
        runtime: captureRuntimeFacts(tracks, renderTracks, project, session),
        materials: captureMaterialFacts(sourceTracks),
    });
}
