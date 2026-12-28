import { captureProjectRootIdentity, hasForeignPendingProjectWrites } from '#/modules/CrdtDocument/useCases';
import { getMidiStoreState } from '#/modules/MIDI/useCases';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { type Clip, type TrackKind } from '../../models/Track';
import { trackStore } from '../../stores/trackStore';
import { getClipIdCensus } from '../clipEditing/getClipIdCensus';

import { captureSelectionBounceRawAuthority, type MidiClipObjectIds } from './captureSelectionBounceRawAuthority';
import { readAutomergeObjectId } from './readAutomergeObjectId';

/** Frozen notes/CC/pitch-bend for one clip id; null when the key is absent. */
export type MidiClipDataSnapshot = {
    notes: readonly unknown[] | null;
    controlChanges: readonly unknown[] | null;
    pitchBends: readonly unknown[] | null;
};

export type ReplayAuthority = {
    clipObjectIds: Map<string, string>;
    midiObjectIds: Map<string, MidiClipObjectIds>;
};

export type CanReplaySelectionBounceTransitionInput = {
    trackId: string;
    targetTrackKind: TrackKind;
    rootIdentity: string;
    expectedClips: readonly Clip[];
    absentClipIds: readonly string[];
    expectedMidiSnapshots: ReadonlyMap<string, MidiClipDataSnapshot>;
    absentMidiClipIds: readonly string[];
    trackObjectId: string | null;
    authority: ReplayAuthority;
};

type RawClipOccurrence = {
    clip: Record<string, unknown>;
    location: 'active' | 'alternative' | 'ghost';
    trackId: unknown;
};

const NULL_MIDI_SNAPSHOT: MidiClipDataSnapshot = { notes: null, controlChanges: null, pitchBends: null };

function normalizeForComparison(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(normalizeForComparison);
    }
    if (isRecord(value)) {
        const normalized: Record<string, unknown> = {};
        for (const [key, entry] of Object.entries(value)) {
            if (entry !== undefined) {
                normalized[key] = normalizeForComparison(entry);
            }
        }
        return normalized;
    }
    return value;
}

function normalizedValuesEqual(left: unknown, right: unknown): boolean {
    return valuesEqual(normalizeForComparison(left), normalizeForComparison(right));
}

function recordRawClipOccurrence(input: {
    census: Map<string, RawClipOccurrence[]>;
    requestedIds: ReadonlySet<string>;
    rawClip: unknown;
    location: RawClipOccurrence['location'];
    trackId: unknown;
}): void {
    const { census, requestedIds, rawClip, location, trackId } = input;
    if (!isRecord(rawClip) || typeof rawClip.id !== 'string' || !requestedIds.has(rawClip.id)) {
        return;
    }
    const entries = census.get(rawClip.id);
    if (entries) {
        entries.push({ clip: rawClip, location, trackId });
    }
}

function collectRawTrackClipOccurrences(
    rawTrack: Record<string, unknown>,
    census: Map<string, RawClipOccurrence[]>,
    requestedIds: ReadonlySet<string>
): void {
    if (Array.isArray(rawTrack.clips)) {
        for (const rawClip of rawTrack.clips) {
            recordRawClipOccurrence({ census, requestedIds, rawClip, location: 'active', trackId: rawTrack.id });
        }
    }
    if (!Array.isArray(rawTrack.alternatives)) {
        return;
    }
    for (const alternative of rawTrack.alternatives) {
        if (
            !isRecord(alternative) ||
            alternative.id === rawTrack.activeAlternativeId ||
            !Array.isArray(alternative.clips)
        ) {
            continue;
        }
        for (const rawClip of alternative.clips) {
            recordRawClipOccurrence({ census, requestedIds, rawClip, location: 'alternative', trackId: rawTrack.id });
        }
    }
}

function collectRawClipCensus(
    rawTracksNode: Record<string, unknown>,
    clipIds: readonly string[]
): Map<string, RawClipOccurrence[]> {
    const requestedIds = new Set(clipIds);
    const census = new Map<string, RawClipOccurrence[]>(clipIds.map((clipId) => [clipId, []]));
    const tracks = Array.isArray(rawTracksNode.tracks) ? rawTracksNode.tracks : [];
    for (const rawTrack of tracks) {
        if (isRecord(rawTrack)) {
            collectRawTrackClipOccurrences(rawTrack, census, requestedIds);
        }
    }
    if (Array.isArray(rawTracksNode.ghostClips)) {
        for (const ghostClip of rawTracksNode.ghostClips) {
            const trackId = isRecord(ghostClip) ? ghostClip.trackId : undefined;
            recordRawClipOccurrence({ census, requestedIds, rawClip: ghostClip, location: 'ghost', trackId });
        }
    }
    return census;
}

function isNullMidiSnapshot(snapshot: MidiClipDataSnapshot): boolean {
    return snapshot.notes === null && snapshot.controlChanges === null && snapshot.pitchBends === null;
}

function liveMidiClipMatchesSnapshot(clipId: string, expected: MidiClipDataSnapshot): boolean {
    const state = getMidiStoreState();
    if (!state) {
        return false;
    }
    const notes = state.notesByClipId[clipId] ?? null;
    const cc = state.ccByClipId[clipId] ?? null;
    const pitchBend = state.pitchBendByClipId[clipId] ?? null;
    return (
        normalizedValuesEqual(notes, expected.notes) &&
        normalizedValuesEqual(cc, expected.controlChanges) &&
        normalizedValuesEqual(pitchBend, expected.pitchBends)
    );
}

function rawMidiEntryMatches(
    rawMap: unknown,
    clipId: string,
    expectedArray: readonly unknown[] | null,
    expectedObjectId: string | null | undefined
): boolean {
    const rawEntry = isRecord(rawMap) ? rawMap[clipId] : undefined;
    if (expectedArray === null) {
        return rawEntry === undefined && (expectedObjectId === undefined || expectedObjectId === null);
    }
    if (!Array.isArray(rawEntry) || !normalizedValuesEqual(rawEntry, expectedArray)) {
        return false;
    }
    if (expectedObjectId !== undefined && expectedObjectId !== null) {
        return readAutomergeObjectId(rawEntry) === expectedObjectId;
    }
    return true;
}

function rawMidiSlotMatches(
    rawMidi: Record<string, unknown>,
    clipId: string,
    expected: MidiClipDataSnapshot,
    objectIds?: MidiClipObjectIds
): boolean {
    return (
        rawMidiEntryMatches(rawMidi.notesByClipId, clipId, expected.notes, objectIds?.notes) &&
        rawMidiEntryMatches(rawMidi.ccByClipId, clipId, expected.controlChanges, objectIds?.cc) &&
        rawMidiEntryMatches(rawMidi.pitchBendByClipId, clipId, expected.pitchBends, objectIds?.pitchBend)
    );
}

function rawMidiMatchesSnapshots({
    rawDoc,
    expectedSnapshots,
    expectedObjectIds,
    absentClipIds,
}: {
    rawDoc: Record<string, unknown>;
    expectedSnapshots: ReadonlyMap<string, MidiClipDataSnapshot>;
    expectedObjectIds: ReadonlyMap<string, MidiClipObjectIds>;
    absentClipIds: readonly string[];
}): boolean {
    if (expectedSnapshots.size === 0 && absentClipIds.length === 0) {
        return true;
    }
    const rawMidi = isRecord(rawDoc.midi) ? rawDoc.midi : null;
    if (!rawMidi) {
        return [...expectedSnapshots.values()].every(isNullMidiSnapshot);
    }
    for (const [clipId, expected] of expectedSnapshots) {
        if (!rawMidiSlotMatches(rawMidi, clipId, expected, expectedObjectIds.get(clipId))) {
            return false;
        }
    }
    for (const clipId of absentClipIds) {
        if (!rawMidiSlotMatches(rawMidi, clipId, NULL_MIDI_SNAPSHOT)) {
            return false;
        }
    }
    return true;
}

function isValidActiveOccurrence(
    occurrence: { clip: unknown; location: 'active' | 'alternative' | 'ghost'; trackId: unknown } | undefined,
    trackId: string,
    expectedClip: Clip
): boolean {
    return (
        occurrence !== undefined &&
        occurrence.location === 'active' &&
        occurrence.trackId === trackId &&
        normalizedValuesEqual(occurrence.clip, expectedClip)
    );
}

function matchesLiveClips({
    liveTrackState,
    trackId,
    expectedClips,
    absentClipIds,
}: {
    liveTrackState: NonNullable<typeof trackStore.value>;
    trackId: string;
    expectedClips: readonly Clip[];
    absentClipIds: readonly string[];
}): boolean {
    const relevantClipIds = [...expectedClips.map((clip) => clip.id), ...absentClipIds];
    const census = getClipIdCensus({ clipIds: relevantClipIds, state: liveTrackState });

    for (const expectedClip of expectedClips) {
        const occurrences = census.get(expectedClip.id) ?? [];
        if (occurrences.length !== 1 || !isValidActiveOccurrence(occurrences.at(0), trackId, expectedClip)) {
            return false;
        }
    }
    return absentClipIds.every((absentId) => (census.get(absentId) ?? []).length === 0);
}

function matchesLiveMidi({
    expectedMidiSnapshots,
    absentMidiClipIds,
}: {
    expectedMidiSnapshots: ReadonlyMap<string, MidiClipDataSnapshot>;
    absentMidiClipIds: readonly string[];
}): boolean {
    for (const [clipId, expectedSnapshot] of expectedMidiSnapshots) {
        if (!liveMidiClipMatchesSnapshot(clipId, expectedSnapshot)) {
            return false;
        }
    }
    return absentMidiClipIds.every((absentMidiClipId) =>
        liveMidiClipMatchesSnapshot(absentMidiClipId, NULL_MIDI_SNAPSHOT)
    );
}

function matchesRawClips({
    rawTracksNode,
    trackId,
    expectedClips,
    absentClipIds,
    expectedClipObjectIds,
}: {
    rawTracksNode: Record<string, unknown>;
    trackId: string;
    expectedClips: readonly Clip[];
    absentClipIds: readonly string[];
    expectedClipObjectIds: ReadonlyMap<string, string>;
}): boolean {
    const relevantClipIds = [...expectedClips.map((clip) => clip.id), ...absentClipIds];
    const rawCensus = collectRawClipCensus(rawTracksNode, relevantClipIds);

    for (const expectedClip of expectedClips) {
        const occurrences = rawCensus.get(expectedClip.id) ?? [];
        const occurrence = occurrences.at(0);
        if (occurrences.length !== 1 || !occurrence || !isValidActiveOccurrence(occurrence, trackId, expectedClip)) {
            return false;
        }
        const expectedObjectId = expectedClipObjectIds.get(expectedClip.id);
        if (expectedObjectId !== undefined && readAutomergeObjectId(occurrence.clip) !== expectedObjectId) {
            return false;
        }
    }
    return absentClipIds.every((absentId) => (rawCensus.get(absentId) ?? []).length === 0);
}

function matchesRawTransitionAuthority(input: CanReplaySelectionBounceTransitionInput): boolean {
    if (input.trackObjectId === null) {
        return true;
    }
    const { rawTrackAuthority } = captureSelectionBounceRawAuthority({
        trackId: input.trackId,
        expectedTrackObjectId: input.trackObjectId,
    });
    if (
        !rawTrackAuthority ||
        rawTrackAuthority.rawTrack.kind !== input.targetTrackKind ||
        !Array.isArray(rawTrackAuthority.rawTrack.clips)
    ) {
        return false;
    }
    if (
        !matchesRawClips({
            rawTracksNode: rawTrackAuthority.rawTracksNode,
            trackId: input.trackId,
            expectedClips: input.expectedClips,
            absentClipIds: input.absentClipIds,
            expectedClipObjectIds: input.authority.clipObjectIds,
        })
    ) {
        return false;
    }
    return rawMidiMatchesSnapshots({
        rawDoc: rawTrackAuthority.rawDoc,
        expectedSnapshots: input.expectedMidiSnapshots,
        expectedObjectIds: input.authority.midiObjectIds,
        absentClipIds: input.absentMidiClipIds,
    });
}

export function canReplaySelectionBounceTransition(input: CanReplaySelectionBounceTransitionInput): boolean {
    const liveTrackState = trackStore.value;
    if (!liveTrackState) {
        return false;
    }
    if (captureProjectRootIdentity() !== input.rootIdentity || hasForeignPendingProjectWrites()) {
        return false;
    }
    const matchingTracks = liveTrackState.tracks.filter((candidate) => candidate.id === input.trackId);
    if (matchingTracks.length !== 1 || matchingTracks.at(0)?.kind !== input.targetTrackKind) {
        return false;
    }

    return (
        matchesLiveClips({
            liveTrackState,
            trackId: input.trackId,
            expectedClips: input.expectedClips,
            absentClipIds: input.absentClipIds,
        }) &&
        matchesLiveMidi({
            expectedMidiSnapshots: input.expectedMidiSnapshots,
            absentMidiClipIds: input.absentMidiClipIds,
        }) &&
        matchesRawTransitionAuthority(input)
    );
}
