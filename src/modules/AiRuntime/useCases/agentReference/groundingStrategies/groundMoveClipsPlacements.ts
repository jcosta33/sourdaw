import { type getAppActionExecutionPolicy } from '#/modules/Command/useCases';
import { CLIP_LOOP_WINDOW_BEAT_TOLERANCE } from '#/utils/clipLoopOrigin';

import { type ProjectContext } from '../../../models/ProjectContext';

import { escapeRegExp } from '../../../transformers/escapeRegExp';
import { findPromptNumbers } from './findPromptNumbers';
import { getMoveBeatAssertions } from './getMoveBeatAssertions';
import { getValueMismatchReason } from './getValueMismatchReason';
import { type ActionPromptScope } from './promptScope';

export type ClipMovePlacement = {
    clipId: string;
    trackId: string;
    startBeat: number;
};

type TargetResolutionRejection = {
    status: 'rejected';
    reason?: string;
};

type AppActionRisk = ReturnType<typeof getAppActionExecutionPolicy>['risk'];

type ResolveClipsInput = {
    assertedIds: unknown;
    capability: 'editable-clip';
    context: ProjectContext;
    dependencyId?: unknown;
    prompt: string;
    risk: AppActionRisk;
};

type ResolveTrackInput = {
    assertedId: string;
    capability: 'track';
    context: ProjectContext;
    prompt: string;
    risk: AppActionRisk;
};

export type GroundMoveClipsResolvers = {
    risk: AppActionRisk;
    resolveClipIds: (input: ResolveClipsInput) => { status: 'resolved'; ids: string[] } | TargetResolutionRejection;
    resolveDestinationTrack: (
        input: ResolveTrackInput
    ) => { status: 'resolved'; id: string } | TargetResolutionRejection;
};

export type GroundMoveClipsPlacementsResult =
    { status: 'resolved'; moves: ClipMovePlacement[] } | { status: 'rejected'; reason: string };

const expectedPlacementKeys = ['clipId', 'trackId', 'startBeat'] as const;
const invalidTargetReason = 'Target moves is not grounded in the user request';
const ambiguousTargetReason = 'Target moves is ambiguous in the user request';
const mismatchedClipsReason = 'Provider target moves does not match the exactly grounded project references';
const mismatchedTrackReason = 'Provider target moves does not match the uniquely grounded project reference';
const invalidBeatReason = 'Provider clip move requires exactly one explicit absolute beat';

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && !Object.is(value, -0);
}

function readPlacementRecord(candidate: unknown): ClipMovePlacement | null {
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
        return null;
    }
    const keys = Object.keys(candidate);
    if (keys.length !== expectedPlacementKeys.length) {
        return null;
    }
    if (!expectedPlacementKeys.every((key) => Object.hasOwn(candidate, key))) {
        return null;
    }

    const entries = new Map<string, unknown>(Object.entries(candidate));
    const clipId = entries.get('clipId');
    const trackId = entries.get('trackId');
    const startBeat = entries.get('startBeat');
    if (!isNonEmptyString(clipId) || !isNonEmptyString(trackId) || !isNonNegativeFiniteNumber(startBeat)) {
        return null;
    }

    return { clipId, trackId, startBeat };
}

function parseClipMovePlacements(assertedMoves: unknown): ClipMovePlacement[] | null {
    if (!Array.isArray(assertedMoves) || assertedMoves.length === 0) {
        return null;
    }

    const placements: ClipMovePlacement[] = [];
    const seenClipIds = new Set<string>();

    for (const candidate of assertedMoves) {
        const placement = readPlacementRecord(candidate);
        if (!placement || seenClipIds.has(placement.clipId)) {
            return null;
        }
        seenClipIds.add(placement.clipId);
        placements.push(placement);
    }

    return placements;
}

const indirectMovePrepositionPattern =
    /\b(?:through|(?:according|next|close|near|adjacent|relative|similar|compared|parallel|opposite|prior)\s+to)\b/iu;
const sourceEndsWithClipTargetPattern = /(?:\bclip□*|□+|\bclips?)["'”’]?$/iu;

function splitDirectMoveScope(
    actionScope: ActionPromptScope
): { sourceText: string; destText: string; destMasked: string } | null {
    if (indirectMovePrepositionPattern.test(actionScope.masked)) {
        return null;
    }
    const separator = /\b(?:to|into)\b/iu.exec(actionScope.masked);
    if (!separator) {
        return null;
    }

    const sourceText = actionScope.text.slice(0, separator.index).trim();
    const sourceMasked = actionScope.masked.slice(0, separator.index).trimEnd();
    if (
        getMoveBeatAssertions(sourceMasked).length > 0 ||
        findPromptNumbers(sourceMasked).length > 0 ||
        !sourceEndsWithClipTargetPattern.test(sourceMasked)
    ) {
        return null;
    }

    const destStart = separator.index + separator[0].length;
    const destRawText = actionScope.text.slice(destStart);
    const destRawMasked = actionScope.masked.slice(destStart);
    const leadingTrim = destRawText.length - destRawText.trimStart().length;
    const destText = destRawText.slice(leadingTrim);
    const destMasked = destRawMasked.slice(leadingTrim);
    if (!sourceText || !destText) {
        return null;
    }

    return { sourceText, destText, destMasked };
}

function mapClipResolutionFailure(reason?: string): string {
    if (reason === 'ambiguous-target') {
        return ambiguousTargetReason;
    }
    if (reason === 'asserted-target-mismatch') {
        return mismatchedClipsReason;
    }
    return invalidTargetReason;
}

function mapTrackResolutionFailure(reason?: string): string {
    if (reason === 'ambiguous-target') {
        return ambiguousTargetReason;
    }
    if (reason === 'asserted-target-mismatch') {
        return mismatchedTrackReason;
    }
    return invalidTargetReason;
}

function matchDirectTrackPrefixLength(destText: string, track: { id: string; name: string }): number | null {
    const references = [track.id, track.name].filter((reference) => reference.trim().length > 0);
    const candidates = references
        .flatMap((reference) => [
            `the ${reference} track`,
            `track ${reference}`,
            `${reference} track`,
            `the ${reference}`,
            reference,
        ])
        .toSorted((left, right) => right.length - left.length);

    for (const candidate of candidates) {
        const pattern = new RegExp(`^${escapeRegExp(candidate)}(?=$|[\\s.,!?])`, 'iu');
        const match = pattern.exec(destText);
        if (match) {
            return match[0].length;
        }
    }

    return null;
}

function parseAnchorBeat(remainderMasked: string): number | null {
    const assertions = getMoveBeatAssertions(remainderMasked);
    if (assertions.length !== 1) {
        return null;
    }

    const [assertion] = assertions;
    if (!assertion) {
        return null;
    }
    const rawValue = assertion[1];
    if (!rawValue || rawValue.endsWith('%') || rawValue.includes('/')) {
        return null;
    }

    const prefix = remainderMasked.slice(0, assertion.index);
    if (!/^\s*(?:at\s+)?$/iu.test(prefix)) {
        return null;
    }

    const suffix = remainderMasked.slice(assertion.index + assertion[0].length);
    if (!/^[\s.,!?]*(?:please[\s.,!?]*)?$/iu.test(suffix)) {
        return null;
    }

    if (findPromptNumbers(remainderMasked).length !== 1) {
        return null;
    }

    const anchorBeat = Number(rawValue);
    if (!Number.isFinite(anchorBeat) || anchorBeat < 0 || Object.is(anchorBeat, -0)) {
        return null;
    }

    return anchorBeat;
}

function resolveSingleDestinationTrackId(placements: readonly ClipMovePlacement[]): string | null {
    const destinationTrackIds = new Set(placements.map((placement) => placement.trackId));
    if (destinationTrackIds.size !== 1) {
        return null;
    }
    return placements[0]?.trackId ?? null;
}

function validatePlacementOffsets(
    placements: readonly ClipMovePlacement[],
    context: ProjectContext,
    anchorBeat: number
): string | null {
    const clipById = new Map(context.tracks.flatMap((track) => track.clips.map((clip) => [clip.id, clip] as const)));
    const sourceClips = placements.map((placement) => clipById.get(placement.clipId));
    if (sourceClips.some((clip) => !clip || !Number.isFinite(clip.startBeat))) {
        return invalidTargetReason;
    }

    const validSourceClips = sourceClips.filter((clip): clip is NonNullable<typeof clip> => clip !== undefined);
    const minStartBeat = Math.min(...validSourceClips.map((clip) => clip.startBeat));
    const delta = anchorBeat - minStartBeat;

    for (const [index, placement] of placements.entries()) {
        const sourceClip = validSourceClips[index];
        if (!sourceClip) {
            return invalidTargetReason;
        }
        const expectedStartBeat = sourceClip.startBeat + delta;
        if (Math.abs(placement.startBeat - expectedStartBeat) > CLIP_LOOP_WINDOW_BEAT_TOLERANCE) {
            return getValueMismatchReason('startBeat');
        }
    }

    return null;
}

/**
 * Grounds a `moveClips` placement array against the request's source clip list, single direct destination track,
 * and one explicit absolute anchor beat. Each placement must preserve its clip's offset from the earliest moved clip.
 */
export function groundMoveClipsPlacements(
    actionScope: ActionPromptScope,
    assertedMoves: unknown,
    context: ProjectContext,
    resolvers: GroundMoveClipsResolvers
): GroundMoveClipsPlacementsResult {
    const placements = parseClipMovePlacements(assertedMoves);
    const scope = splitDirectMoveScope(actionScope);
    if (!placements || !scope) {
        return { status: 'rejected', reason: invalidTargetReason };
    }

    const resolvedClips = resolvers.resolveClipIds({
        assertedIds: placements.map((placement) => placement.clipId),
        capability: 'editable-clip',
        context,
        prompt: scope.sourceText,
        risk: resolvers.risk,
    });
    if (resolvedClips.status === 'rejected') {
        return { status: 'rejected', reason: mapClipResolutionFailure(resolvedClips.reason) };
    }

    const destinationTrackId = resolveSingleDestinationTrackId(placements);
    if (destinationTrackId === null) {
        return { status: 'rejected', reason: mismatchedTrackReason };
    }

    const resolvedTrack = resolvers.resolveDestinationTrack({
        assertedId: destinationTrackId,
        capability: 'track',
        context,
        prompt: `to ${scope.destText}`,
        risk: resolvers.risk,
    });
    if (resolvedTrack.status === 'rejected') {
        return { status: 'rejected', reason: mapTrackResolutionFailure(resolvedTrack.reason) };
    }

    const destinationTrack = context.tracks.find((track) => track.id === resolvedTrack.id);
    if (!destinationTrack) {
        return { status: 'rejected', reason: invalidTargetReason };
    }
    const matchedPrefixLength = matchDirectTrackPrefixLength(scope.destText, destinationTrack);
    if (matchedPrefixLength === null) {
        return { status: 'rejected', reason: invalidTargetReason };
    }

    const anchorBeat = parseAnchorBeat(scope.destMasked.slice(matchedPrefixLength));
    if (anchorBeat === null) {
        return { status: 'rejected', reason: invalidBeatReason };
    }

    const offsetError = validatePlacementOffsets(placements, context, anchorBeat);
    if (offsetError !== null) {
        return { status: 'rejected', reason: offsetError };
    }

    return {
        status: 'resolved',
        moves: placements.map((placement) => ({
            clipId: placement.clipId,
            trackId: resolvedTrack.id,
            startBeat: placement.startBeat,
        })),
    };
}
