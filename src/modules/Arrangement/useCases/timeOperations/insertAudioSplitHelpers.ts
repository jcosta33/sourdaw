import { getAudioSourcePositionSeconds, resolveAudioSourceOffsetSeconds } from '#/utils/audioSourceTime';
import { loopOriginEntry, shiftLoopOriginEntry } from '#/utils/clipLoopOrigin';
import { valuesEqual } from '#/utils/structuralEquality';

import { type Clip, type Track } from '../../models/Track';
import { type TrackState } from '../../repositories/track/getTrackState';
import {
    type ClipSatelliteEntry,
    type ClipSatelliteStateRestorePlan,
    type ClipSatelliteTransition,
    createClipSatelliteTransitionPlan,
} from '../../stores/clipSatelliteState';
import { type AutomationLaneValue } from '../clip/readClipScopedAutomationLanes';
import { relocateAudioSourceTimeFields } from '../clip/relocateAudioSourceTimeFields';
import { consumedStretchFactor } from '../clipEditing/consumedStretchFactor';
import { cutEdgeFadeEntry } from '../clipEditing/cutEdgeFadeEntry';
import { prepareAudioClipCutFields } from '../clipEditing/prepareAudioClipCutFields';
import { prepareClipSplitSatellites } from '../clipEditing/splitClipSatellites';
import { stripCutEdgeMicroFades } from '../clipEditing/stripCutEdgeMicroFades';
import {
    type TakeReKeySourceClipCollection,
    captureTakeReKeyTransitions,
} from '../comping/captureTakeReKeyTransitions';
import { type TakeReKeyClipWindow, type TakeReKeyLaneTransition } from '../comping/takeReKeyTransition';
import { liveTempoTimeline } from '../liveTempoTimeline';

import { rebaseInsertSplitTakeReKeyTransitions } from './rebaseInsertSplitTakeReKeyTransitions';
import { timeOperationAlternativeOwners } from './timeOperationAlternativeOwners';
import { type TimeOperationDependencies } from './timeOperationDependencies';

export type InsertTimeOperation = {
    type: 'insert';
    atBeat: number;
    durationBeats: number;
};

export type InsertClipIdentityRequest = {
    role: 'insert-right';
    sourceTrackId: string;
    sourceClipId: string;
};

export type InsertClipReplayIdentity = {
    role: string;
    sourceTrackId: string;
    sourceClipId: string;
    targetClipId: string;
};

export type SplitAudioInsertRecord = {
    sourceTrackId: string;
    sourceClip: Clip;
    fragmentClipId: string;
    clipRelativeSplitBeats: number;
    contentSplitBeats: number;
    absoluteSplitBeats: number;
};

export type InsertTakeOwner = {
    id: string;
    source: Track;
    acceptsClipUpdate: boolean;
    clips: readonly {
        id: string;
        source: Clip;
    }[];
};

type AutomationLanePoint = AutomationLaneValue['points'][number];

type SatelliteEntryPair = {
    expected: ClipSatelliteEntry;
    replacement: ClipSatelliteEntry;
};

type AutomationPreparationInput = Parameters<TimeOperationDependencies['prepareAutomationTimeOperation']>[0];
type AutomationPreparationResult = ReturnType<TimeOperationDependencies['prepareAutomationTimeOperation']>;

function isStraddlingAudioClip(clip: Clip, atBeat: number): boolean {
    return clip.type === 'audio' && clip.startBeat < atBeat && clip.endBeat > atBeat;
}

function sourceContentBeatAt(clip: Clip, beat: number): number {
    const tempo = liveTempoTimeline.tempoAtBeat(clip.startBeat);
    const startOffsetSeconds = resolveAudioSourceOffsetSeconds(clip, tempo);
    const elapsedSeconds = liveTempoTimeline.secondsAtBeat(beat) - liveTempoTimeline.secondsAtBeat(clip.startBeat);
    const linearSourceSeconds = getAudioSourcePositionSeconds(
        startOffsetSeconds,
        elapsedSeconds,
        consumedStretchFactor(clip)
    );
    return (linearSourceSeconds * tempo) / 60;
}

function resolveInsertedLoopOrigin(clip: Clip): number | undefined {
    return clip.loopEnabled ? (clip.loopOriginBeat ?? clip.startBeat) : clip.loopOriginBeat;
}

function isFiniteShiftedBeat(beat: number | undefined, durationBeats: number): boolean {
    return beat === undefined || Number.isFinite(beat + durationBeats);
}

function hasValidStraddlingAudioInsert(clip: Clip, operation: InsertTimeOperation): boolean {
    const shiftedEndBeat = clip.endBeat + operation.durationBeats;
    if (!Number.isFinite(shiftedEndBeat) || shiftedEndBeat < 0) {
        return false;
    }
    if (
        !isFiniteShiftedBeat(resolveInsertedLoopOrigin(clip), operation.durationBeats) ||
        !isFiniteShiftedBeat(clip.audioLoopPassOriginBeat, operation.durationBeats)
    ) {
        return false;
    }
    const rawOffsetBeats =
        (clip.audioOffsetBeats ?? 0) + (operation.atBeat - clip.startBeat) * consumedStretchFactor(clip);
    if (!Number.isFinite(rawOffsetBeats) || !Number.isFinite(sourceContentBeatAt(clip, operation.atBeat))) {
        return false;
    }
    return (
        prepareAudioClipCutFields(clip, clip.startBeat, 0) !== null &&
        prepareAudioClipCutFields(clip, operation.atBeat, operation.durationBeats) !== null
    );
}

function collectInsertClipIdentityRequests(
    owners: readonly InsertTakeOwner[],
    operation: InsertTimeOperation
): readonly InsertClipIdentityRequest[] {
    const requests: InsertClipIdentityRequest[] = [];
    for (const owner of owners) {
        if (!owner.acceptsClipUpdate) {
            continue;
        }
        for (const normalizedClip of owner.clips) {
            const clip = normalizedClip.source;
            if (isStraddlingAudioClip(clip, operation.atBeat)) {
                requests.push({
                    role: 'insert-right',
                    sourceTrackId: owner.id,
                    sourceClipId: clip.id,
                });
            }
        }
    }
    return requests;
}

function insertClipGeometry(clip: Clip, operation: InsertTimeOperation): Clip {
    if (clip.endBeat <= operation.atBeat) {
        return clip;
    }
    if (clip.startBeat >= operation.atBeat) {
        return {
            ...clip,
            startBeat: clip.startBeat + operation.durationBeats,
            endBeat: clip.endBeat + operation.durationBeats,
            // The whole clip relocates past the insert without touching its
            // content offset; the loop anchor rides the same delta so the
            // shift cannot re-roll which passes sound (#4988). Unanchored
            // clips keep the key absent — the inverse plan's snapshot is
            // compared structurally against the normalized live state.
            ...shiftLoopOriginEntry(clip, operation.durationBeats),
            ...relocateAudioSourceTimeFields(clip, operation.durationBeats),
        };
    }
    return {
        ...clip,
        endBeat: clip.endBeat + operation.durationBeats,
    };
}

function splitInsertedAudioClip(input: {
    clip: Clip;
    operation: InsertTimeOperation;
    targetClipId: string;
    trackId: string;
}): { leftClip: Clip; rightClip: Clip; record: SplitAudioInsertRecord } | null {
    const { clip, operation, targetClipId, trackId } = input;
    const leftSource = prepareAudioClipCutFields(clip, clip.startBeat, 0);
    const rightSource = prepareAudioClipCutFields(clip, operation.atBeat, operation.durationBeats);
    if (!leftSource || !rightSource) {
        return null;
    }
    const timelineDelta = operation.atBeat - clip.startBeat;
    const contentSplitBeats = sourceContentBeatAt(clip, operation.atBeat);
    const anchoredLoopOrigin = resolveInsertedLoopOrigin(clip);
    const leftClip: Clip = stripCutEdgeMicroFades(
        {
            ...clip,
            endBeat: operation.atBeat,
            name: `${clip.name} (L)`,
            ...cutEdgeFadeEntry({ start: false, end: true }),
            ...loopOriginEntry(anchoredLoopOrigin),
            ...leftSource,
        },
        { start: false, end: true }
    );
    const rightClip: Clip = stripCutEdgeMicroFades(
        {
            ...clip,
            id: targetClipId,
            startBeat: operation.atBeat + operation.durationBeats,
            endBeat: clip.endBeat + operation.durationBeats,
            name: `${clip.name} (R)`,
            ...cutEdgeFadeEntry({ start: true, end: false }),
            audioOffsetBeats: contentSplitBeats,
            ...loopOriginEntry(
                anchoredLoopOrigin === undefined ? undefined : anchoredLoopOrigin + operation.durationBeats
            ),
            ...rightSource,
        },
        { start: true, end: false }
    );
    const record: SplitAudioInsertRecord = {
        sourceTrackId: trackId,
        sourceClip: clip,
        fragmentClipId: targetClipId,
        clipRelativeSplitBeats: timelineDelta,
        contentSplitBeats,
        absoluteSplitBeats: operation.atBeat,
    };
    return { leftClip, rightClip, record };
}

function indexInsertIdentities(identities: readonly InsertClipReplayIdentity[]): ReadonlyMap<string, string> {
    const map = new Map<string, string>();
    for (const identity of identities) {
        if (identity.role === 'insert-right') {
            map.set(`${identity.sourceTrackId}:${identity.sourceClipId}`, identity.targetClipId);
        }
    }
    return map;
}

function prepareInsertedOwnerClips(input: {
    owner: InsertTakeOwner;
    operation: InsertTimeOperation;
    insertTargets: ReadonlyMap<string, string>;
    splitAudioClips: SplitAudioInsertRecord[];
}): { changed: boolean; clips: Clip[] } | null {
    let trackChanged = false;
    const clips: Clip[] = [];
    for (const normalizedClip of input.owner.clips) {
        const source = normalizedClip.source;
        if (isStraddlingAudioClip(source, input.operation.atBeat)) {
            const targetClipId = input.insertTargets.get(`${input.owner.id}:${source.id}`);
            if (targetClipId === undefined) {
                throw new Error(`Missing prepared insert-right identity for clip ${source.id}`);
            }
            const split = splitInsertedAudioClip({
                clip: source,
                operation: input.operation,
                targetClipId,
                trackId: input.owner.id,
            });
            if (!split) {
                return null;
            }
            trackChanged = true;
            clips.push(split.leftClip, split.rightClip);
            input.splitAudioClips.push(split.record);
            continue;
        }
        const clip = insertClipGeometry(source, input.operation);
        if (clip !== source) {
            trackChanged = true;
        }
        clips.push(clip);
    }
    return { changed: trackChanged, clips };
}

function prepareInsertedTracks(input: {
    state: TrackState;
    owners: readonly InsertTakeOwner[];
    operation: InsertTimeOperation;
    identities: readonly InsertClipReplayIdentity[];
}): { state: TrackState; splitAudioClips: SplitAudioInsertRecord[] } | null {
    const insertTargets = indexInsertIdentities(input.identities);
    const splitAudioClips: SplitAudioInsertRecord[] = [];
    let changed = false;
    const tracks: Track[] = [];
    for (const owner of input.owners) {
        if (!owner.acceptsClipUpdate) {
            tracks.push(owner.source);
            continue;
        }
        const prepared = prepareInsertedOwnerClips({
            owner,
            operation: input.operation,
            insertTargets,
            splitAudioClips,
        });
        if (!prepared) {
            return null;
        }
        if (!prepared.changed) {
            tracks.push(owner.source);
            continue;
        }
        changed = true;
        tracks.push({ ...owner.source, clips: prepared.clips });
    }
    if (!changed) {
        return { state: input.state, splitAudioClips };
    }
    return { state: { ...input.state, tracks }, splitAudioClips };
}

function shiftPointsByDelta(points: readonly AutomationLanePoint[], deltaBeats: number): AutomationLanePoint[] | null {
    const shifted: AutomationLanePoint[] = [];
    for (const point of points) {
        const beat = point.beat + deltaBeats;
        if (!Number.isFinite(beat)) {
            return null;
        }
        shifted.push({ ...point, beat });
    }
    return shifted;
}

function shiftAutomationLanePoints(lane: AutomationLaneValue, deltaBeats: number): AutomationLaneValue | null {
    const points = shiftPointsByDelta(lane.points, deltaBeats);
    if (!points) {
        return null;
    }
    const shiftedLane: AutomationLaneValue = { ...lane, points };
    if (lane.trimPoints !== undefined) {
        const trimPoints = shiftPointsByDelta(lane.trimPoints, deltaBeats);
        if (!trimPoints) {
            return null;
        }
        shiftedLane.trimPoints = trimPoints;
    }
    if (lane.ghostPoints !== undefined) {
        const ghostPoints = shiftPointsByDelta(lane.ghostPoints, deltaBeats);
        if (!ghostPoints) {
            return null;
        }
        shiftedLane.ghostPoints = ghostPoints;
    }
    return shiftedLane;
}

function collectSplitSatelliteEntries(
    satellites: ReturnType<typeof prepareClipSplitSatellites>,
    fragmentClipId: string,
    target: SatelliteEntryPair[]
): void {
    const previousLeft = satellites.previous[0];
    const nextLeft = satellites.next[0];
    if (previousLeft && nextLeft && !valuesEqual(previousLeft, nextLeft)) {
        target.push({ expected: previousLeft, replacement: nextLeft });
    }
    const nextRight = satellites.next[1];
    // Omit null-only right-fragment entries so clipSatellitePlan stays minimal when the source carried no satellites.
    if (nextRight && (nextRight.gainEnvelope !== null || nextRight.warpState !== null)) {
        target.push({
            expected: { clipId: fragmentClipId, gainEnvelope: null, warpState: null },
            replacement: nextRight,
        });
    }
}

function prepareInsertSplitSatellites(
    splitAudioClips: readonly SplitAudioInsertRecord[],
    durationBeats: number
): { satelliteEntries: SatelliteEntryPair[]; laneCopies: AutomationLaneValue[] } | null {
    const satelliteEntries: SatelliteEntryPair[] = [];
    const laneCopies: AutomationLaneValue[] = [];
    for (const record of splitAudioClips) {
        const satellites = prepareClipSplitSatellites({
            clipId: record.sourceClip.id,
            rightClipId: record.fragmentClipId,
            clipRelativeSplitBeats: record.clipRelativeSplitBeats,
            contentSplitBeats: record.contentSplitBeats,
            absoluteSplitBeats: record.absoluteSplitBeats,
        });
        collectSplitSatelliteEntries(satellites, record.fragmentClipId, satelliteEntries);
        for (const lane of satellites.rightAutomationLanes) {
            const shiftedLane = shiftAutomationLanePoints(lane, durationBeats);
            if (!shiftedLane) {
                return null;
            }
            laneCopies.push(shiftedLane);
        }
    }
    return { satelliteEntries, laneCopies };
}

function mergeClipSatelliteRestorePlan(
    basePlan: ClipSatelliteStateRestorePlan,
    entries: readonly SatelliteEntryPair[]
): ClipSatelliteStateRestorePlan {
    if (entries.length === 0) {
        return basePlan;
    }
    return {
        version: 1,
        expected: {
            version: 1,
            entries: [...basePlan.expected.entries, ...entries.map((pair) => pair.expected)],
        },
        replacement: {
            version: 1,
            entries: [...basePlan.replacement.entries, ...entries.map((pair) => pair.replacement)],
        },
    };
}

function prepareOperationAutomationAndSatellites(input: {
    operation: { type: 'insert'; atBeat: number; durationBeats: number } | { type: 'delete' | 'duplicate' };
    ownerOperation: AutomationPreparationInput['operation'];
    automationOwners: AutomationPreparationInput['owners'];
    splitAudioClips: readonly SplitAudioInsertRecord[];
    clipIdentityTransition: ClipSatelliteTransition;
    prepareAutomationTimeOperation: (input: AutomationPreparationInput) => AutomationPreparationResult;
}): { automationPreparation: AutomationPreparationResult; clipSatellitePlan: ClipSatelliteStateRestorePlan } | null {
    let satelliteEntries: SatelliteEntryPair[] = [];
    let laneCopies: AutomationLaneValue[] = [];
    if (input.operation.type === 'insert' && input.splitAudioClips.length > 0) {
        const prepared = prepareInsertSplitSatellites(input.splitAudioClips, input.operation.durationBeats);
        if (!prepared) {
            return null;
        }
        satelliteEntries = prepared.satelliteEntries;
        laneCopies = prepared.laneCopies;
    }

    const automationInput: AutomationPreparationInput = {
        operation: input.ownerOperation,
        owners: input.automationOwners,
        removedClipIds: input.clipIdentityTransition.removedClipIds,
        clipIdMigrations: input.clipIdentityTransition.migrations,
    };
    if (input.operation.type === 'insert' && input.splitAudioClips.length > 0) {
        automationInput.preservedClipIds = input.splitAudioClips.map((record) => record.sourceClip.id);
    }
    if (laneCopies.length > 0) {
        automationInput.clipLaneCopies = laneCopies;
    }
    const automationPreparation = input.prepareAutomationTimeOperation(automationInput);
    if (automationPreparation.status !== 'ready') {
        return null;
    }

    const baseSatellitePlan = createClipSatelliteTransitionPlan(input.clipIdentityTransition);
    if (!baseSatellitePlan) {
        return null;
    }
    return {
        automationPreparation,
        clipSatellitePlan: mergeClipSatelliteRestorePlan(baseSatellitePlan, satelliteEntries),
    };
}

function collectOwnerInsertWindows(
    owner: InsertTakeOwner,
    splitByClipId: ReadonlyMap<string, SplitAudioInsertRecord>,
    operation: InsertTimeOperation
): { windows: TakeReKeyClipWindow[]; sourceClips: Clip[] } {
    const windows: TakeReKeyClipWindow[] = [];
    const sourceClips: Clip[] = [];
    for (const normalizedClip of owner.clips) {
        const clip = normalizedClip.source;
        const splitRecord = splitByClipId.get(clip.id);
        if (splitRecord) {
            windows.push(
                {
                    sourceClipId: clip.id,
                    targetClipId: clip.id,
                    sourceStartBeat: clip.startBeat,
                    sourceEndBeat: operation.atBeat,
                    targetStartBeat: clip.startBeat,
                    targetEndBeat: operation.atBeat,
                },
                {
                    sourceClipId: clip.id,
                    targetClipId: splitRecord.fragmentClipId,
                    sourceStartBeat: operation.atBeat,
                    sourceEndBeat: clip.endBeat,
                    targetStartBeat: operation.atBeat + operation.durationBeats,
                    targetEndBeat: clip.endBeat + operation.durationBeats,
                }
            );
            sourceClips.push(clip);
            continue;
        }
        if (clip.startBeat >= operation.atBeat) {
            windows.push({
                sourceClipId: clip.id,
                targetClipId: clip.id,
                sourceStartBeat: clip.startBeat,
                sourceEndBeat: clip.endBeat,
                targetStartBeat: clip.startBeat + operation.durationBeats,
                targetEndBeat: clip.endBeat + operation.durationBeats,
            });
            sourceClips.push(clip);
        }
    }
    return { windows, sourceClips };
}

function captureInsertTakeReKeyTransitions(
    owners: readonly InsertTakeOwner[],
    splitAudioClips: readonly SplitAudioInsertRecord[],
    operation: InsertTimeOperation
): readonly TakeReKeyLaneTransition[] {
    if (splitAudioClips.length === 0) {
        return [];
    }
    const splitByClipId = new Map(splitAudioClips.map((record) => [record.sourceClip.id, record]));
    const windowsByTrackId = new Map<string, TakeReKeyClipWindow[]>();
    const sourceClips: Clip[] = [];
    for (const owner of owners) {
        if (!owner.acceptsClipUpdate) {
            continue;
        }
        const collected = collectOwnerInsertWindows(owner, splitByClipId, operation);
        if (collected.windows.length > 0) {
            windowsByTrackId.set(owner.id, collected.windows);
            sourceClips.push(...collected.sourceClips);
        }
    }
    const sourceClipCollections: readonly TakeReKeySourceClipCollection[] =
        timeOperationAlternativeOwners.collectSourceClipCollections(
            owners.filter((owner) => windowsByTrackId.has(owner.id))
        );
    const transitions = captureTakeReKeyTransitions({
        sourceClips,
        sourceClipCollections,
        windowsByTrackId,
        removedClipIds: new Set(),
        deleteStartBeat: operation.atBeat,
        deleteEndBeat: operation.atBeat,
        operationKind: 'clip-transform',
    });
    return rebaseInsertSplitTakeReKeyTransitions(transitions, splitAudioClips, operation);
}

export const insertAudioSplitHelpers = {
    isStraddlingAudioClip,
    hasValidStraddlingAudioInsert,
    collectInsertClipIdentityRequests,
    insertClipGeometry,
    prepareInsertedTracks,
    prepareOperationAutomationAndSatellites,
    captureInsertTakeReKeyTransitions,
};
