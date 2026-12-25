import { CLIP_LOOP_WINDOW_BEAT_TOLERANCE } from '#/utils/clipLoopOrigin';

import { type ProjectContext } from '../../../models/ProjectContext';

import { escapeRegExp } from './escapeRegExp';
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

type ResolveClipsInput = {
    assertedIds: unknown;
    capability: 'editable-clip';
    context: ProjectContext;
    prompt: string;
    risk: 'low' | 'medium' | 'high';
};

type ResolveTrackInput = {
    assertedId: string;
    capability: 'track';
    context: ProjectContext;
    prompt: string;
    risk: 'low' | 'medium' | 'high';
};

export type GroundMoveClipsPlacementsInput = {
    actionScope: ActionPromptScope;
    assertedMoves: unknown;
    context: ProjectContext;
    risk: 'low' | 'medium' | 'high';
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

    const entries = new Map(Object.entries(candidate));
    const clipId = entries.get('clipId');
    const trackId = entries.get('trackId');
    const startBeat = entries.get('startBeat');
    if (typeof clipId !== 'string' || clipId.trim().length === 0) {
        return null;
    }
    if (typeof trackId !== 'string' || trackId.trim().length === 0) {
        return null;
    }
    if (typeof startBeat !== 'number' || !Number.isFinite(startBeat) || startBeat < 0) {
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

function splitDirectMoveScope(
    actionScope: ActionPromptScope
): { sourceText: string; destText: string; destMasked: string } | null {
    if (/\b(?:through|(?:according|next)\s+to)\b/iu.test(actionScope.masked)) {
        return null;
    }
    const separator = /\b(?:to|into)\b/iu.exec(actionScope.masked);
    if (!separator) {
        return null;
    }

    const sourceText = actionScope.text.slice(0, separator.index).trim();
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
    if (!Number.isFinite(anchorBeat) || anchorBeat < 0) {
        return null;
    }

    return anchorBeat;
}

/**
 * Grounds a `moveClips` placement array against the request's source clip list, single direct destination track,
 * and one explicit absolute anchor beat. Each placement must preserve its clip's offset from the earliest moved clip.
 */
export function groundMoveClipsPlacements(input: GroundMoveClipsPlacementsInput): GroundMoveClipsPlacementsResult {
    const placements = parseClipMovePlacements(input.assertedMoves);
    if (!placements) {
        return { status: 'rejected', reason: invalidTargetReason };
    }

    const scope = splitDirectMoveScope(input.actionScope);
    if (!scope) {
        return { status: 'rejected', reason: invalidTargetReason };
    }

    const clipIds = placements.map((placement) => placement.clipId);
    const resolvedClips = input.resolveClipIds({
        assertedIds: clipIds,
        capability: 'editable-clip',
        context: input.context,
        prompt: scope.sourceText,
        risk: input.risk,
    });
    if (resolvedClips.status === 'rejected') {
        return { status: 'rejected', reason: mapClipResolutionFailure(resolvedClips.reason) };
    }

    const destinationTrackIds = new Set(placements.map((placement) => placement.trackId));
    if (destinationTrackIds.size !== 1) {
        return { status: 'rejected', reason: mismatchedTrackReason };
    }
    const [firstPlacement] = placements;
    if (!firstPlacement) {
        return { status: 'rejected', reason: invalidTargetReason };
    }
    const destinationTrackId = firstPlacement.trackId;

    const resolvedTrack = input.resolveDestinationTrack({
        assertedId: destinationTrackId,
        capability: 'track',
        context: input.context,
        prompt: `to ${scope.destText}`,
        risk: input.risk,
    });
    if (resolvedTrack.status === 'rejected') {
        return { status: 'rejected', reason: mapTrackResolutionFailure(resolvedTrack.reason) };
    }

    const destinationTrack = input.context.tracks.find((track) => track.id === resolvedTrack.id);
    if (!destinationTrack) {
        return { status: 'rejected', reason: invalidTargetReason };
    }

    const matchedPrefixLength = matchDirectTrackPrefixLength(scope.destText, destinationTrack);
    if (matchedPrefixLength === null) {
        return { status: 'rejected', reason: invalidTargetReason };
    }

    const remainderMasked = scope.destMasked.slice(matchedPrefixLength);
    const anchorBeat = parseAnchorBeat(remainderMasked);
    if (anchorBeat === null) {
        return { status: 'rejected', reason: invalidBeatReason };
    }

    const clipById = new Map(
        input.context.tracks.flatMap((track) => track.clips.map((clip) => [clip.id, clip] as const))
    );
    const sourceClips = placements.map((placement) => clipById.get(placement.clipId));
    if (sourceClips.some((clip) => !clip || !Number.isFinite(clip.startBeat))) {
        return { status: 'rejected', reason: invalidTargetReason };
    }

    const validSourceClips = sourceClips.filter((clip): clip is NonNullable<typeof clip> => clip !== undefined);
    const minStartBeat = Math.min(...validSourceClips.map((clip) => clip.startBeat));
    const delta = anchorBeat - minStartBeat;

    for (const [index, placement] of placements.entries()) {
        const sourceClip = validSourceClips[index];
        if (!sourceClip) {
            return { status: 'rejected', reason: invalidTargetReason };
        }
        const expectedStartBeat = sourceClip.startBeat + delta;
        if (Math.abs(placement.startBeat - expectedStartBeat) > CLIP_LOOP_WINDOW_BEAT_TOLERANCE) {
            return { status: 'rejected', reason: getValueMismatchReason('startBeat') };
        }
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
