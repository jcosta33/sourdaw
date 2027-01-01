import { getCurrentAutomergeStorageMutationOwner } from '#/infra/store/storage/createAutomergeStorage';
import { isExactAutomationLaneSnapshots } from '#/modules/Automation/useCases';
import { type CommandSourceProof } from '#/modules/CrdtDocument/events';
import {
    captureProjectRootIdentity,
    getCrdtDoc,
    hasForeignPendingProjectWrites,
    stageCommandSourcePublication,
} from '#/modules/CrdtDocument/useCases';
import { tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { type AppAction, type HandlerCommitValidation } from '#/utils/handlerContract';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';
import { DEFAULT_TEMPO_BPM } from '#/utils/tempoDefaults';
import { readTempoMapRows } from '#/utils/tempoMapRowPlan';
import { type TempoSourceClock } from '#/utils/tempoSourceClock';

import { isExactClipSnapshot } from '../../stores/isExactClipSnapshot';
import { projectAudioSourcePrefixTracks } from '../../stores/projectAudioSourcePrefixTracks';
import { decodeExactTakeLaneSnapshots, takeLaneStore } from '../../stores/takeLaneStore';
import { trackStore } from '../../stores/trackStore';
import { projectTakeLaneSnapshots } from '../comping/projectTakeLaneSnapshots';
import { reKeyedTakeLaneOwnersMatchStore } from '../comping/reKeyedTakeLaneOwnersMatchStore';

import { audioClipStartTrimState } from './audioClipStartTrimState';
import { clipSplitSource } from './clipSplitSource';
import { observeClipSplitSource } from './observeClipSplitSource';
import { type PreparedClipSplit } from './preparedClipSplit';
import { type ClipFieldReplayContext } from './projectClipFields';
import { projectClipReplayPrefix } from './projectClipReplayPrefix';
import { readClipSplitSourceAuthority } from './readClipSplitSourceAuthority';

type Root = Readonly<Record<string, unknown>>;
type SplitSourceTransitions = NonNullable<PreparedClipSplit['takeReKeyTransitions']>;

function readSplitSourceOwners(
    document: Root,
    trackId: string,
    clipIds: ReadonlySet<string>,
    laneIds: ReadonlySet<string>
) {
    const tracks: readonly unknown[] =
        isRecord(document.tracks) && Array.isArray(document.tracks.tracks) ? document.tracks.tracks : [];
    const lanes: readonly unknown[] =
        isRecord(document.takeLanes) && Array.isArray(document.takeLanes.lanes) ? document.takeLanes.lanes : [];
    return clipSplitSource.json({
        clips: Array.from(tracks).flatMap((track) => {
            if (!isRecord(track) || !Array.isArray(track.clips)) {
                return [];
            }
            return Array.from(track.clips)
                .filter((clip) => isRecord(clip) && clipIds.has(String(clip.id)))
                .map((clip) => ({ trackId: track.id, clip: isRecord(clip) ? clipSplitSource.fields(clip) : null }));
        }),
        lanes: Array.from(lanes)
            .filter((lane) => isRecord(lane) && (lane.trackId === trackId || laneIds.has(String(lane.id))))
            .map((lane) => {
                if (!isRecord(lane)) {
                    return null;
                }
                let takes: ReturnType<typeof clipSplitSource.takeFields>[] | null = null;
                if (Array.isArray(lane.takes)) {
                    takes = Array.from(lane.takes).filter(isRecord).map(clipSplitSource.takeFields);
                }
                return {
                    id: lane.id,
                    trackId: lane.trackId,
                    takes,
                    regions: lane.activeCompRegions,
                    gaps: lane.baseGapAudioSources,
                };
            }),
        clock: {
            tempo: isRecord(document.transport) ? document.transport.tempo : DEFAULT_TEMPO_BPM,
            changes: readTempoMapRows(document),
        },
    });
}

function readAuthoritativeSplitPrefix(
    root: Root,
    priorActions: readonly AppAction[],
    replayContext: ClipFieldReplayContext | undefined
) {
    const lanes = isRecord(root.takeLanes) ? root.takeLanes.lanes : [];
    const takes = Array.isArray(lanes) ? decodeExactTakeLaneSnapshots(Array.from(lanes), 'source-prefix') : null;
    const automation = isRecord(root.automation) ? root.automation.lanes : [];
    const changes = readTempoMapRows(root);
    const tempo = isRecord(root.transport) ? root.transport.tempo : DEFAULT_TEMPO_BPM;
    if (
        !takes ||
        !isExactAutomationLaneSnapshots(automation) ||
        !changes ||
        typeof tempo !== 'number' ||
        !Number.isFinite(tempo) ||
        tempo <= 0
    ) {
        return null;
    }
    return projectClipReplayPrefix(
        priorActions,
        {
            tracks: projectAudioSourcePrefixTracks(root.tracks ?? { tracks: [] }),
            takeLanes: takes,
            automationLanes: Array.from(automation),
            clock: { tempo, changes },
        },
        replayContext
    );
}

function prefixTakeLanesMatchPlan(prefixTakeLanes: readonly unknown[], plan: PreparedClipSplit): boolean {
    if (plan.sourceTakeLanes === undefined) {
        return true;
    }
    return valuesEqual(
        projectTakeLaneSnapshots(
            prefixTakeLanes.filter((lane) => isRecord(lane) && lane.trackId === plan.previous.trackId)
        ),
        projectTakeLaneSnapshots(plan.sourceTakeLanes)
    );
}

function prefixClipMatchesPlan(
    prefix: NonNullable<ReturnType<typeof readAuthoritativeSplitPrefix>>,
    plan: PreparedClipSplit,
    clock: TempoSourceClock
): boolean {
    const owners = prefix.clips.filter((row) => row.clip.id === plan.previous.leftClip.id);
    const current = owners[0];
    if (owners.length !== 1 || !current) {
        return false;
    }
    const transitions = plan.takeReKeyTransitions ?? [];
    return (
        current.owningTrackId === plan.previous.trackId &&
        isExactClipSnapshot(current.clip, plan.previous.leftClip.id, current.owningTrackId) &&
        current.clip.locked === plan.previous.leftClip.locked &&
        valuesEqual(clipSplitSource.fields(current.clip), clipSplitSource.fields(plan.previous.leftClip)) &&
        !prefix.clips.some((row) => row.clip.id === plan.rightClipId) &&
        valuesEqual(prefix.clock, clock) &&
        reKeyedTakeLaneOwnersMatchStore(transitions, 'apply', [], prefix.takeLanes)
    );
}

function matchesAuthoritativeSplitPrefix(input: {
    root: Root;
    plan: PreparedClipSplit;
    clock: TempoSourceClock;
    priorActions: readonly AppAction[];
    replayContext: ClipFieldReplayContext | undefined;
}): boolean {
    const prefix = readAuthoritativeSplitPrefix(input.root, input.priorActions, input.replayContext);
    if (!prefix) {
        return false;
    }
    return (
        prefixClipMatchesPlan(prefix, input.plan, input.clock) && prefixTakeLanesMatchPlan(prefix.takeLanes, input.plan)
    );
}

function matchesWrittenSplitSource(
    plan: PreparedClipSplit,
    transitions: NonNullable<PreparedClipSplit['takeReKeyTransitions']>,
    current: unknown
): boolean {
    const expectedClips = clipSplitSource.json(
        [plan.next.leftClip, plan.next.rightClip].flatMap((clip) =>
            clip ? [{ trackId: plan.next.trackId, clip: clipSplitSource.fields(clip) }] : []
        )
    );
    if (!isRecord(current) || !valuesEqual(current.clips, expectedClips)) {
        return false;
    }
    for (const transition of transitions) {
        const lane = takeLaneStore.value?.lanes.find((row) => row.id === transition.laneId);
        if (
            !lane ||
            lane.trackId !== transition.trackId ||
            !valuesEqual(
                clipSplitSource.json(lane.takes.map(clipSplitSource.takeFields)),
                clipSplitSource.json(transition.takesAfter.map(clipSplitSource.takeFields))
            ) ||
            !valuesEqual(clipSplitSource.json(lane.activeCompRegions), clipSplitSource.json(transition.regionsAfter)) ||
            !valuesEqual(
                clipSplitSource.json(lane.baseGapAudioSources),
                clipSplitSource.json(transition.baseGapAudioSourcesAfter)
            )
        ) {
            return false;
        }
    }
    return true;
}

function stageSplitSourceValidation(input: {
    plan: PreparedClipSplit;
    undoEntryId: string;
    reference: CommandSourceProof;
    transitions: SplitSourceTransitions;
    observation: ReturnType<typeof observeClipSplitSource>;
}): HandlerCommitValidation {
    const { plan, undoEntryId, reference, transitions, observation } = input;
    try {
        const publish = stageCommandSourcePublication(
            clipSplitSource.kind,
            clipSplitSource.projection(undoEntryId, plan.previous, plan.next, transitions),
            reference
        );
        return {
            documentId: 'root',
            beforeCommit: observation.beforeCommit,
            beforeMutation: observation.beforeMutation,
            validateDocument: observation.validateDocument,
            release: observation.release,
            afterPublication: publish,
        };
    } catch (error) {
        observation.release();
        throw error;
    }
}

/** Only the retained forward plan in its entered command owner can attest this event. */
export function captureClipSplitSource({
    plan,
    clock,
    undoEntryId,
    reference,
    priorActions,
    replayContext,
}: {
    plan: PreparedClipSplit;
    clock: TempoSourceClock;
    undoEntryId: string | undefined;
    reference: CommandSourceProof;
    priorActions: readonly AppAction[];
    replayContext?: ClipFieldReplayContext;
}): { validation: HandlerCommitValidation; captureWrittenState: () => boolean } | null {
    const owner = getCurrentAutomergeStorageMutationOwner();
    const root = getCrdtDoc<Root>('root');
    if (
        !owner ||
        !root ||
        !undoEntryId ||
        hasForeignPendingProjectWrites() ||
        !valuesEqual(audioClipStartTrimState.captureClock(), clock) ||
        !matchesAuthoritativeSplitPrefix({ root, plan, clock, priorActions, replayContext })
    ) {
        return null;
    }
    const identity = captureProjectRootIdentity();
    const clipIds = new Set([plan.previous.leftClip.id, plan.rightClipId]);
    const transitions = plan.takeReKeyTransitions ?? [];
    const laneIds = new Set(transitions.map((row) => row.laneId));
    const read = (document: Root) => readSplitSourceOwners(document, plan.previous.trackId, clipIds, laneIds);
    const projected = () =>
        read({
            ...getCrdtDoc('root'),
            tracks: trackStore.value,
            takeLanes: takeLaneStore.value,
            transport: transportStore.value,
            tempoMap: tempoMapStore.value,
        });
    const takeIds = new Set(
        transitions.flatMap((row) => [...row.takesBefore, ...row.takesAfter].map((take) => take.id))
    );
    const readOwners = (document: Root) => {
        const authority = readClipSplitSourceAuthority(document, {
            trackId: plan.previous.trackId,
            rightClipId: plan.rightClipId,
            clipIds,
            laneIds,
            takeIds,
        });
        return authority === null ? null : { source: read(document), authority };
    };
    const before = readOwners(root);
    if (!before) {
        return null;
    }
    const observation = observeClipSplitSource({ root, before, identity, owner, read, projected, readOwners });
    const validation = stageSplitSourceValidation({ plan, undoEntryId, reference, transitions, observation });
    return {
        captureWrittenState: () => {
            const current = projected();
            if (!matchesWrittenSplitSource(plan, transitions, current)) {
                return false;
            }
            return observation.recordWrittenState(current);
        },
        validation,
    };
}
