import { getAudioSourcePositionSeconds, resolveAudioSourceOffsetSeconds } from '#/utils/audioSourceTime';
import { continuesLoopingMidiPhase, midiFragmentWindowEntry, shiftLoopOriginEntry } from '#/utils/clipLoopOrigin';
import { hasExactAudioSourceFields } from '#/utils/hasExactAudioSourceFields';

import { type Clip } from '../../models/Track';
import { type TrackState } from '../../repositories/track/getTrackState';
import { createClipWriteTargetIndex } from '../../stores/resolveEligibleClipWriteTarget';
import { liveTempoTimeline } from '../liveTempoTimeline';
import { type TimeOperationDependencies } from '../timeOperations/timeOperationDependencies';

import { consumedStretchFactor } from './consumedStretchFactor';

export type SelectedTimeRangeOperation = {
    type: 'delete-selected-time-range';
    startBeat: number;
    endBeat: number;
    trackIds: readonly string[];
};

export type ClipIdentityRequest = {
    role: 'selected-delete-right';
    sourceTrackId: string;
    sourceClipId: string;
};

export type ClipReplayIdentity = ClipIdentityRequest & {
    targetClipId: string;
};

export type MidiPreparation = ReturnType<TimeOperationDependencies['prepareMidiGlobalTimeTransaction']>;
export type MidiReplayPlan = MidiPreparation['replayPlan'];

export type SelectedTimeRangeDeletionReplayPlan = {
    version: 1;
    operation: SelectedTimeRangeOperation;
    clips: readonly ClipReplayIdentity[];
    midi: MidiReplayPlan;
};

export type ExecuteSelectedTimeRangeDeletionInput = {
    startBeat: number;
    endBeat: number;
    trackIds: readonly string[];
    replayPlan?: SelectedTimeRangeDeletionReplayPlan;
};

export type ValidatedInput = {
    operation: SelectedTimeRangeOperation;
    suppliedReplayPlan: unknown;
};

export type NormalizedStore = Extract<ReturnType<typeof createClipWriteTargetIndex>, { status: 'valid' }>;
export type NormalizedOwner = NormalizedStore['tracks'][number];

const INPUT_KEYS = ['startBeat', 'endBeat', 'trackIds'] as const;
const INPUT_WITH_REPLAY_KEYS = ['startBeat', 'endBeat', 'trackIds', 'replayPlan'] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    const valueKeys = Object.keys(value);
    return valueKeys.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isUnknownArray(value: unknown): value is unknown[] {
    return Array.isArray(value);
}

function hasExactOptionalReplayKey(value: Record<string, unknown>): boolean {
    if (Object.hasOwn(value, 'replayPlan')) {
        return hasExactKeys(value, INPUT_WITH_REPLAY_KEYS);
    }
    return hasExactKeys(value, INPUT_KEYS);
}

function isNonEmptyId(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

/**
 * A selected track id must name a stored track exactly, without padding.
 * Stored ids themselves only need to be non-empty; a hydrated document may
 * already carry an id with whitespace that the request must match verbatim.
 */
function isTrimmedTrackId(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0 && value.trim() === value;
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function isFiniteNonNegative(value: unknown): value is number {
    return isFiniteNumber(value) && value >= 0;
}

function validateTrackIds(value: unknown): readonly string[] | null {
    if (!Array.isArray(value)) {
        return null;
    }

    const seen = new Set<string>();
    const trackIds: string[] = [];
    for (const trackId of value) {
        if (!isTrimmedTrackId(trackId) || seen.has(trackId)) {
            return null;
        }
        seen.add(trackId);
        trackIds.push(trackId);
    }
    return trackIds;
}

function validateInput(input: unknown): ValidatedInput | null {
    if (!isPlainObject(input) || !hasExactOptionalReplayKey(input)) {
        return null;
    }
    if (!isFiniteNonNegative(input.startBeat)) {
        return null;
    }
    if (!isFiniteNumber(input.endBeat) || input.endBeat <= input.startBeat) {
        return null;
    }
    const trackIds = validateTrackIds(input.trackIds);
    if (!trackIds) {
        return null;
    }

    return {
        operation: {
            type: 'delete-selected-time-range',
            startBeat: input.startBeat,
            endBeat: input.endBeat,
            trackIds,
        },
        suppliedReplayPlan: input.replayPlan,
    };
}

function isNullableString(value: unknown): boolean {
    return value === null || typeof value === 'string';
}

function hasValidTrackIdentity(track: Record<string, unknown>): boolean {
    return isNonEmptyId(track.id) && typeof track.name === 'string' && Array.isArray(track.clips);
}

function hasValidTrackKind(track: Record<string, unknown>): boolean {
    return (
        track.kind === 'audio' ||
        track.kind === 'midi' ||
        track.kind === 'bus' ||
        track.kind === 'master' ||
        track.kind === 'folder' ||
        track.kind === 'vca'
    );
}

function hasValidTrackFlags(track: Record<string, unknown>): boolean {
    if (typeof track.muted !== 'boolean' || typeof track.soloed !== 'boolean' || typeof track.armed !== 'boolean') {
        return false;
    }
    if (
        typeof track.frozen !== 'boolean' ||
        typeof track.collapsed !== 'boolean' ||
        typeof track.hidden !== 'boolean'
    ) {
        return false;
    }
    if (
        typeof track.disabled !== 'boolean' ||
        typeof track.soloSafe !== 'boolean' ||
        typeof track.followChordTrack !== 'boolean'
    ) {
        return false;
    }
    return true;
}

function hasValidTrackLevels(track: Record<string, unknown>): boolean {
    return isFiniteNumber(track.gain) && isFiniteNumber(track.pan) && isFiniteNumber(track.height);
}

function hasValidTrackStrings(track: Record<string, unknown>): boolean {
    return (
        typeof track.color === 'string' &&
        typeof track.outputId === 'string' &&
        typeof track.notes === 'string' &&
        typeof track.activeAlternativeId === 'string'
    );
}

function hasValidTrackCollections(track: Record<string, unknown>): boolean {
    return (
        Array.isArray(track.devices) &&
        Array.isArray(track.sends) &&
        Array.isArray(track.midiFx) &&
        Array.isArray(track.alternatives)
    );
}

function hasValidTrackOptionalIds(track: Record<string, unknown>): boolean {
    return (
        isNullableString(track.parentId) &&
        isNullableString(track.groupId) &&
        isNullableString(track.inputId) &&
        isNullableString(track.vcaGroupId) &&
        isNullableString(track.midiOutputTrackId)
    );
}

function hasValidTrackMonitoring(track: Record<string, unknown>): boolean {
    return track.inputMonitoring === 'auto' || track.inputMonitoring === 'on' || track.inputMonitoring === 'off';
}

function hasValidTrackAutomationMode(track: Record<string, unknown>): boolean {
    return (
        track.automationMode === 'read' ||
        track.automationMode === 'write' ||
        track.automationMode === 'touch' ||
        track.automationMode === 'latch' ||
        track.automationMode === 'off'
    );
}

function validateTrack(track: unknown): boolean {
    if (!isPlainObject(track)) {
        return false;
    }
    if (!hasValidTrackIdentity(track)) {
        return false;
    }
    if (!hasValidTrackKind(track)) {
        return false;
    }
    if (!hasValidTrackFlags(track)) {
        return false;
    }
    if (!hasValidTrackLevels(track)) {
        return false;
    }
    if (!hasValidTrackStrings(track)) {
        return false;
    }
    if (!hasValidTrackCollections(track)) {
        return false;
    }
    if (!hasValidTrackOptionalIds(track)) {
        return false;
    }
    if (!hasValidTrackMonitoring(track)) {
        return false;
    }
    if (!hasValidTrackAutomationMode(track)) {
        return false;
    }
    return isPlainObject(track.freezeState);
}

function hasValidClipIdentity(clip: Record<string, unknown>): boolean {
    return isNonEmptyId(clip.id) && isNonEmptyId(clip.trackId) && typeof clip.name === 'string';
}

function hasValidClipTimes(clip: Record<string, unknown>): boolean {
    if (!isFiniteNonNegative(clip.startBeat) || !isFiniteNonNegative(clip.endBeat)) {
        return false;
    }
    if (clip.endBeat <= clip.startBeat) {
        return false;
    }
    return clip.type === 'audio' || clip.type === 'midi';
}

function hasValidClipMixFields(clip: Record<string, unknown>): boolean {
    if (!isFiniteNumber(clip.fadeInBeats) || !isFiniteNumber(clip.fadeOutBeats) || !isFiniteNumber(clip.gain)) {
        return false;
    }
    return typeof clip.color === 'string' && typeof clip.locked === 'boolean' && typeof clip.muted === 'boolean';
}

function hasValidClipOffsets(clip: Record<string, unknown>): boolean {
    if (clip.audioOffsetBeats !== undefined && !isFiniteNumber(clip.audioOffsetBeats)) {
        return false;
    }
    if (clip.midiOffsetBeats !== undefined && !isFiniteNumber(clip.midiOffsetBeats)) {
        return false;
    }
    return true;
}

function validateClip(clip: unknown): boolean {
    if (!isPlainObject(clip)) {
        return false;
    }
    if (!hasValidClipIdentity(clip)) {
        return false;
    }
    if (!hasValidClipTimes(clip)) {
        return false;
    }
    if (!hasValidClipMixFields(clip)) {
        return false;
    }
    if (!hasValidClipOffsets(clip)) {
        return false;
    }
    return hasExactAudioSourceFields(clip);
}

function validateStore(state: TrackState): NormalizedStore | null {
    const normalized = createClipWriteTargetIndex(state);
    if (normalized.status !== 'valid') {
        return null;
    }
    for (const owner of normalized.tracks) {
        if (!validateTrack(owner.source)) {
            return null;
        }
        for (const clip of owner.clips) {
            if (!validateClip(clip.source)) {
                return null;
            }
        }
    }
    return normalized;
}

function resolveRequestedOwners(
    normalized: NormalizedStore,
    trackIds: readonly string[]
): readonly NormalizedOwner[] | null {
    const owners: NormalizedOwner[] = [];
    for (const trackId of trackIds) {
        const owner = normalized.tracksById.get(trackId);
        if (!owner || !owner.acceptsClipUpdate) {
            return null;
        }
        owners.push(owner);
    }
    return owners;
}

function isValidComputedOffset(value: number): boolean {
    return Number.isFinite(value);
}

/** Content beats consumed by `timelineBeats` of a clip — what the runtimes
 *  play (1x unless stretch is on, the bounded ratio when it is), the same
 *  conversion the ordinary split applies to both the audio and warp axes. */
function contentBeatsConsumed(clip: Clip, timelineBeats: number): number {
    return timelineBeats * consumedStretchFactor(clip);
}

/** The audio anchor law for a cut at `endBeat` (MIDI clips take the MIDI laws below). */
function selectedRangeRightLoopOriginEntry(clip: Clip, endBeat: number) {
    if (clip.type === 'audio' && clip.audioOffsetSeconds !== undefined) {
        return {};
    }
    const timelineDelta = endBeat - clip.startBeat;
    return shiftLoopOriginEntry(clip, timelineDelta - contentBeatsConsumed(clip, timelineDelta));
}

/** The spanning fragment's content fields: the MIDI fragment law, or the audio anchor law above. */
function selectedRangeRightContentEntry(clip: Clip, endBeat: number) {
    if (clip.type === 'midi') {
        return midiFragmentWindowEntry(clip, endBeat, endBeat);
    }
    return { midiOffsetBeats: 0, ...selectedRangeRightLoopOriginEntry(clip, endBeat) };
}

/**
 * The content fields of a clip whose head the range removes: a start trim to
 * `endBeat` in place, so everything after the range plays where it did. A MIDI
 * clip keeps its notes and advances its content offset by the trimmed span. A
 * looping one also keeps the source's loop length and anchor
 * (`midiFragmentWindowEntry` with the fragment's head on the cut), so its
 * passes stay on the source's grid. One that does not loop keeps its anchor
 * untouched, as `trimClipStart` does; that fragment law re-bases notes, which
 * a trim does not. An audio clip takes the audio anchor law.
 */
function selectedRangeHeadTrimContentEntry(clip: Clip, endBeat: number) {
    if (continuesLoopingMidiPhase(clip)) {
        return midiFragmentWindowEntry(clip, endBeat, endBeat);
    }
    if (clip.type === 'midi') {
        return { midiOffsetBeats: (clip.midiOffsetBeats ?? 0) + (endBeat - clip.startBeat) };
    }
    return selectedRangeRightLoopOriginEntry(clip, endBeat);
}

function sourceContentBeatAt(clip: Clip, beat: number): number {
    if (clip.type !== 'audio' || clip.audioOffsetSeconds === undefined) {
        return (clip.audioOffsetBeats ?? 0) + contentBeatsConsumed(clip, beat - clip.startBeat);
    }
    const tempo = liveTempoTimeline.tempoAtBeat(clip.startBeat);
    const seconds = getAudioSourcePositionSeconds(
        resolveAudioSourceOffsetSeconds(clip, tempo),
        liveTempoTimeline.secondsAtBeat(beat) - liveTempoTimeline.secondsAtBeat(clip.startBeat),
        consumedStretchFactor(clip)
    );
    return (seconds * tempo) / 60;
}

function isValidComputedBeat(value: number): boolean {
    return Number.isFinite(value) && value >= 0;
}

function hasValidSpanningMidiComputedValues(
    clip: Clip,
    operation: SelectedTimeRangeOperation,
    midiOffset: number
): boolean {
    const splitBeat = operation.endBeat - clip.startBeat + midiOffset;
    const discardBeforeBeat = operation.startBeat - clip.startBeat + midiOffset;
    if (!isValidComputedBeat(splitBeat) || !isValidComputedBeat(discardBeforeBeat)) {
        return false;
    }
    return discardBeforeBeat <= splitBeat;
}

function hasValidComputedClipValues(clip: Clip, operation: SelectedTimeRangeOperation): boolean {
    const spansRange = clip.startBeat < operation.startBeat && clip.endBeat > operation.endBeat;
    const overlapsRightEdge = clip.startBeat < operation.endBeat && clip.endBeat > operation.endBeat;
    if (spansRange || overlapsRightEdge) {
        const nextAudioOffset =
            (clip.audioOffsetBeats ?? 0) + contentBeatsConsumed(clip, operation.endBeat - clip.startBeat);
        if (!isValidComputedOffset(nextAudioOffset)) {
            return false;
        }
    }
    if (spansRange && clip.type === 'midi') {
        return hasValidSpanningMidiComputedValues(clip, operation, clip.midiOffsetBeats ?? 0);
    }
    return true;
}

function validateComputedValues(owners: readonly NormalizedOwner[], operation: SelectedTimeRangeOperation): boolean {
    for (const owner of owners) {
        for (const normalizedClip of owner.clips) {
            if (!hasValidComputedClipValues(normalizedClip.source, operation)) {
                return false;
            }
        }
    }
    return true;
}

export const selectedTimeRangeDeletionInput = {
    contentBeatsConsumed,
    selectedRangeHeadTrimContentEntry,
    selectedRangeRightContentEntry,
    sourceContentBeatAt,
    isPlainObject,
    hasExactKeys,
    isUnknownArray,
    isNonEmptyId,
    isTrimmedTrackId,
    validateInput,
    validateStore,
    resolveRequestedOwners,
    validateComputedValues,
};
