import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { type StemImportRole } from '../../models/StemImportRole';
import { PAN_FIELD_FULL_SCALE } from '../../models/Track';
import { isExactTrackSnapshot } from '../../stores/isExactTrackSnapshot';

import { hasCleanCreatedTrackDefaults } from './hasCleanCreatedTrackDefaults';

type DiscardImportedStemSetPayload = Extract<AppAction, { type: 'discardImportedStemSet' }>['payload'];
type ImportStemSetActionPayload = Extract<AppAction, { type: 'importStemSet' }>['payload'];
type StemSnapshot = ImportStemSetActionPayload['stems'][number];

const STEM_ROLES: ReadonlySet<StemImportRole> = new Set<StemImportRole>([
    'kick',
    'snare',
    'hi-hat',
    'tom',
    'percussion',
    'bass',
    'guitar-left',
    'guitar-right',
    'keys',
    'synth',
    'lead-vocal',
    'backing-vocal',
    'fx',
    'other',
]);

const DISCARD_KEYS = ['folderId', 'stemTrackIds', 'guards'] as const;
const GUARD_ENTRY_KEYS = ['trackId', 'generatedMidiStateGuard'] as const;
const GUARD_KEYS = ['entityJson', 'midiByClipIdJson'] as const;

const IMPORT_REQUIRED_KEYS = ['selectionId', 'groupName', 'projectTempo', 'folderId', 'stems'] as const;
const IMPORT_OPTIONAL_KEYS = ['folderColor', 'folderAlternativeId'] as const;

const STEM_REQUIRED_KEYS = [
    'stemId',
    'sourceName',
    'role',
    'sourceTempo',
    'durationSeconds',
    'sourceBytes',
    'decodedBytes',
    'audioBufferId',
    'trackId',
    'trackName',
    'trackGain',
    'trackPan',
    'clipId',
] as const;
const STEM_OPTIONAL_KEYS = ['assetHash', 'assetLeaseId', 'trackColor', 'trackAlternativeId'] as const;

const EMPTY_STEM_MIDI_GUARD = {
    notes: { present: false, value: [] },
    cc: { present: false, value: [] },
    pitchBends: { present: false, value: [] },
    migrated: false,
} as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (!isRecord(value)) {
        return false;
    }
    const proto: unknown = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function hasAllowedKeys(
    value: Record<string, unknown>,
    requiredKeys: readonly string[],
    optionalKeys: readonly string[] = []
): boolean {
    const allowed = new Set([...requiredKeys, ...optionalKeys]);
    return (
        requiredKeys.every((key) => Object.hasOwn(value, key)) && Object.keys(value).every((key) => allowed.has(key))
    );
}

function isDenseArray(value: unknown): value is unknown[] {
    return Array.isArray(value) && Object.keys(value).length === value.length;
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function isFinitePositive(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isFiniteNonNegative(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isOptionalField(value: Record<string, unknown>, key: string, accepts: (field: unknown) => boolean): boolean {
    return !Object.hasOwn(value, key) || value[key] === undefined || accepts(value[key]);
}

function parseJsonString(raw: string): { valid: true; value: unknown } | { valid: false } {
    try {
        return { valid: true, value: JSON.parse(raw) };
    } catch {
        return { valid: false };
    }
}

type ParsedGuardTrack = {
    track: ReturnType<typeof parseTrackFromGuard>;
    midiByClipId: Record<string, unknown>;
};

function parseTrackFromGuard(entityJson: string, expectedTrackId: string) {
    const parsed = parseJsonString(entityJson);
    if (!parsed.valid || !isExactTrackSnapshot(parsed.value, expectedTrackId)) {
        return null;
    }
    return parsed.value;
}

function parseGuardEntry(entry: unknown, expectedTrackId: string): ParsedGuardTrack | null {
    if (!isPlainRecord(entry) || !hasAllowedKeys(entry, GUARD_ENTRY_KEYS) || entry.trackId !== expectedTrackId) {
        return null;
    }
    const guard = entry.generatedMidiStateGuard;
    if (
        !isPlainRecord(guard) ||
        !hasAllowedKeys(guard, GUARD_KEYS) ||
        typeof guard.entityJson !== 'string' ||
        typeof guard.midiByClipIdJson !== 'string'
    ) {
        return null;
    }
    const track = parseTrackFromGuard(guard.entityJson, expectedTrackId);
    const midiParsed = parseJsonString(guard.midiByClipIdJson);
    if (!track || !midiParsed.valid || !isPlainRecord(midiParsed.value)) {
        return null;
    }
    return { track, midiByClipId: midiParsed.value };
}

function isValidFolderGuard(folderGuard: ParsedGuardTrack | null): folderGuard is {
    track: NonNullable<ParsedGuardTrack['track']>;
    midiByClipId: Record<string, unknown>;
} {
    if (!folderGuard || !folderGuard.track) {
        return false;
    }
    const { track } = folderGuard;
    return (
        track.kind === 'folder' &&
        track.parentId === null &&
        track.clips.length === 0 &&
        track.gain === 0.8 &&
        hasCleanCreatedTrackDefaults(track, { soloSafe: false, checkPanZero: true }) &&
        Object.keys(folderGuard.midiByClipId).length === 0
    );
}

const STEM_CLIP_REQUIRED_KEYS = [
    'id',
    'trackId',
    'name',
    'startBeat',
    'endBeat',
    'type',
    'audioBufferId',
    'fadeInBeats',
    'fadeOutBeats',
    'gain',
    'color',
    'locked',
    'muted',
    'stretchMode',
    'stretchRatio',
] as const;
const STEM_CLIP_OPTIONAL_KEYS = ['assetHash'] as const;

function hasCleanStemClipTimingAndStretch(clip: NonNullable<ParsedGuardTrack['track']>['clips'][number]): boolean {
    return (
        clip.type === 'audio' &&
        clip.startBeat === 0 &&
        clip.endBeat > 0 &&
        isNonEmptyString(clip.audioBufferId) &&
        clip.stretchMode === 'timestretch' &&
        isFinitePositive(clip.stretchRatio)
    );
}

function hasCleanStemClipDefaults(clip: NonNullable<ParsedGuardTrack['track']>['clips'][number]): boolean {
    const record: Record<string, unknown> = { ...clip };
    if (!hasAllowedKeys(record, STEM_CLIP_REQUIRED_KEYS, STEM_CLIP_OPTIONAL_KEYS)) {
        return false;
    }
    if (!isOptionalField(record, 'assetHash', isNonEmptyString)) {
        return false;
    }
    return (
        hasCleanStemClipTimingAndStretch(clip) &&
        clip.fadeInBeats === 0 &&
        clip.fadeOutBeats === 0 &&
        clip.gain === 1 &&
        clip.color === '' &&
        clip.locked === false &&
        clip.muted === false
    );
}

function hasValidStemGuardTrack(
    track: ParsedGuardTrack['track'],
    folderId: string
): track is NonNullable<ParsedGuardTrack['track']> {
    return (
        track !== null &&
        track.kind === 'audio' &&
        track.parentId === folderId &&
        track.clips.length === 1 &&
        hasCleanCreatedTrackDefaults(track, { soloSafe: false, checkPanZero: false })
    );
}

function isValidStemGuard(
    stemGuard: ParsedGuardTrack | null,
    stemTrackId: string,
    folderId: string,
    clipIds: Set<string>
): stemGuard is { track: NonNullable<ParsedGuardTrack['track']>; midiByClipId: Record<string, unknown> } {
    if (!stemGuard || !hasValidStemGuardTrack(stemGuard.track, folderId)) {
        return false;
    }
    const clip = stemGuard.track.clips[0];
    return (
        clip !== undefined &&
        hasCleanStemClipDefaults(clip) &&
        clip.trackId === stemTrackId &&
        !clipIds.has(clip.id) &&
        valuesEqual(stemGuard.midiByClipId, { [clip.id]: EMPTY_STEM_MIDI_GUARD })
    );
}

function readDiscardTargetIds(payload: unknown): { folderId: string; targetIds: string[]; guards: unknown[] } | null {
    if (!isPlainRecord(payload) || !hasAllowedKeys(payload, DISCARD_KEYS)) {
        return null;
    }
    if (
        !isNonEmptyString(payload.folderId) ||
        !isDenseArray(payload.stemTrackIds) ||
        payload.stemTrackIds.length === 0 ||
        !payload.stemTrackIds.every(isNonEmptyString)
    ) {
        return null;
    }
    const targetIds = [payload.folderId, ...payload.stemTrackIds];
    if (
        new Set(targetIds).size !== targetIds.length ||
        !isDenseArray(payload.guards) ||
        payload.guards.length !== targetIds.length
    ) {
        return null;
    }
    return { folderId: payload.folderId, targetIds, guards: payload.guards };
}

function parseAndValidateDiscardGuards(payload: unknown): {
    folder: NonNullable<ParsedGuardTrack['track']>;
    stems: Array<NonNullable<ParsedGuardTrack['track']>>;
} | null {
    const target = readDiscardTargetIds(payload);
    if (!target) {
        return null;
    }
    const folderGuard = parseGuardEntry(target.guards[0], target.folderId);
    if (!isValidFolderGuard(folderGuard)) {
        return null;
    }
    const stemTracks: Array<NonNullable<ParsedGuardTrack['track']>> = [];
    const clipIds = new Set<string>();
    for (let index = 1; index < target.targetIds.length; index += 1) {
        const stemTrackId = target.targetIds[index];
        const stemGuard = stemTrackId ? parseGuardEntry(target.guards[index], stemTrackId) : null;
        if (!stemTrackId || !isValidStemGuard(stemGuard, stemTrackId, target.folderId, clipIds)) {
            return null;
        }
        const clip = stemGuard.track.clips[0];
        if (!clip) {
            return null;
        }
        clipIds.add(clip.id);
        stemTracks.push(stemGuard.track);
    }
    return { folder: folderGuard.track, stems: stemTracks };
}

export function isDiscardImportedStemSetSessionPayload(payload: unknown): payload is DiscardImportedStemSetPayload {
    return parseAndValidateDiscardGuards(payload) !== null;
}

function hasValidStemMetrics(value: Record<string, unknown>): boolean {
    return (
        isFinitePositive(value.sourceTempo) &&
        isFinitePositive(value.durationSeconds) &&
        isFiniteNonNegative(value.sourceBytes) &&
        isFiniteNonNegative(value.decodedBytes) &&
        isFiniteNonNegative(value.trackGain) &&
        typeof value.trackPan === 'number' &&
        Number.isFinite(value.trackPan) &&
        value.trackPan >= -PAN_FIELD_FULL_SCALE &&
        value.trackPan <= PAN_FIELD_FULL_SCALE
    );
}

function hasValidStemOptionalFields(value: Record<string, unknown>): boolean {
    return (
        isOptionalField(value, 'assetHash', isNonEmptyString) &&
        isOptionalField(value, 'assetLeaseId', isNonEmptyString) &&
        isOptionalField(value, 'trackColor', (field) => typeof field === 'string') &&
        isOptionalField(value, 'trackAlternativeId', isNonEmptyString) &&
        Boolean(value.assetLeaseId) === Boolean(value.assetHash)
    );
}

function hasValidStemIdFields(value: Record<string, unknown>, folderId: string): boolean {
    return (
        isNonEmptyString(value.stemId) &&
        isNonEmptyString(value.sourceName) &&
        typeof value.role === 'string' &&
        STEM_ROLES.has(value.role as StemImportRole) &&
        isNonEmptyString(value.audioBufferId) &&
        isNonEmptyString(value.trackId) &&
        value.trackId !== folderId &&
        isNonEmptyString(value.trackName) &&
        isNonEmptyString(value.clipId)
    );
}

function isValidStemSnapshot(value: unknown, folderId: string): value is StemSnapshot {
    return (
        isPlainRecord(value) &&
        hasAllowedKeys(value, STEM_REQUIRED_KEYS, STEM_OPTIONAL_KEYS) &&
        hasValidStemIdFields(value, folderId) &&
        hasValidStemMetrics(value) &&
        hasValidStemOptionalFields(value)
    );
}

function hasValidStemsArray(stems: unknown, folderId: string): boolean {
    if (!isDenseArray(stems) || stems.length === 0) {
        return false;
    }
    const stemIds = new Set<string>();
    const trackIds = new Set<string>();
    const clipIds = new Set<string>();
    for (const stem of stems) {
        if (
            !isValidStemSnapshot(stem, folderId) ||
            stemIds.has(stem.stemId) ||
            trackIds.has(stem.trackId) ||
            clipIds.has(stem.clipId)
        ) {
            return false;
        }
        stemIds.add(stem.stemId);
        trackIds.add(stem.trackId);
        clipIds.add(stem.clipId);
    }
    return true;
}

function hasValidImportStemSetHeader(value: Record<string, unknown>): boolean {
    return (
        isNonEmptyString(value.selectionId) &&
        isNonEmptyString(value.groupName) &&
        isFinitePositive(value.projectTempo) &&
        isOptionalField(value, 'folderColor', (field) => typeof field === 'string') &&
        isOptionalField(value, 'folderAlternativeId', isNonEmptyString)
    );
}

function isValidImportStemSetPayload(value: unknown): value is ImportStemSetActionPayload {
    if (!isPlainRecord(value) || !hasAllowedKeys(value, IMPORT_REQUIRED_KEYS, IMPORT_OPTIONAL_KEYS)) {
        return false;
    }
    if (!isNonEmptyString(value.folderId) || !hasValidImportStemSetHeader(value)) {
        return false;
    }
    return hasValidStemsArray(value.stems, value.folderId);
}

function stemClipMatchesSnapshot(
    clip: NonNullable<ParsedGuardTrack['track']>['clips'][number],
    stem: StemSnapshot,
    projectTempo: number
): boolean {
    const expectedAssetHash = stem.assetHash ? stem.assetHash : undefined;
    return (
        clip.id === stem.clipId &&
        clip.name === stem.trackName &&
        clip.startBeat === 0 &&
        clip.endBeat === (stem.durationSeconds * stem.sourceTempo) / 60 &&
        clip.audioBufferId === stem.audioBufferId &&
        clip.assetHash === expectedAssetHash &&
        clip.stretchMode === 'timestretch' &&
        clip.stretchRatio === projectTempo / stem.sourceTempo
    );
}

function stemGuardMatchesSnapshot(
    track: NonNullable<ParsedGuardTrack['track']>,
    stem: StemSnapshot,
    projectTempo: number
): boolean {
    const clip = track.clips[0];
    const trackMatches =
        track.name === stem.trackName &&
        track.gain === stem.trackGain &&
        track.pan === stem.trackPan &&
        (!stem.trackColor || track.color === stem.trackColor) &&
        (!stem.trackAlternativeId || track.activeAlternativeId === stem.trackAlternativeId);
    return clip !== undefined && trackMatches && stemClipMatchesSnapshot(clip, stem, projectTempo);
}

function folderMatchesImportPayload(
    folder: NonNullable<ParsedGuardTrack['track']>,
    actionPayload: ImportStemSetActionPayload
): boolean {
    return (
        folder.name === actionPayload.groupName &&
        (!actionPayload.folderColor || folder.color === actionPayload.folderColor) &&
        (!actionPayload.folderAlternativeId || folder.activeAlternativeId === actionPayload.folderAlternativeId)
    );
}

export function isImportStemSetSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (
        entry.action.type !== 'importStemSet' ||
        entry.inverseAction?.type !== 'discardImportedStemSet' ||
        entry.redoAction?.type !== 'importStemSet'
    ) {
        return false;
    }
    const actionPayload = entry.action.payload;
    const inversePayload = entry.inverseAction.payload;
    const parsed = parseAndValidateDiscardGuards(inversePayload);
    if (
        !parsed ||
        !isValidImportStemSetPayload(actionPayload) ||
        !valuesEqual(entry.redoAction.payload, actionPayload)
    ) {
        return false;
    }
    const stemIdsMatch = valuesEqual(
        inversePayload.stemTrackIds,
        actionPayload.stems.map((stem) => stem.trackId)
    );
    if (
        inversePayload.folderId !== actionPayload.folderId ||
        !stemIdsMatch ||
        !folderMatchesImportPayload(parsed.folder, actionPayload)
    ) {
        return false;
    }
    return actionPayload.stems.every((stem, index) => {
        const stemTrack = parsed.stems[index];
        return stemTrack !== undefined && stemGuardMatchesSnapshot(stemTrack, stem, actionPayload.projectTempo);
    });
}
