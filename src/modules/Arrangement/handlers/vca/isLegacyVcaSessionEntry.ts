import { resolveLevelFields, VCA_LEVEL_LAW, VCA_MAX_GAIN } from '#/utils/audioLevelLaw';
import { type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

const RESTORE_KEYS = ['groupRows', 'groupGains', 'groupMemberships', 'trackMemberships'] as const;
const GROUP_ROW_KEYS = ['groupId', 'expected', 'replacement'] as const;
const GROUP_PLACEMENT_KEYS = ['group', 'index'] as const;
const VCA_GROUP_KEYS = ['id', 'name', 'gain', 'muted', 'trackIds'] as const;
const GROUP_GAIN_KEYS = ['groupId', 'expectedGain', 'replacementGain'] as const;
const GROUP_MEMBERSHIP_KEYS = ['groupId', 'trackId', 'expectedIndices', 'replacementIndices'] as const;
const TRACK_MEMBERSHIP_KEYS = ['trackId', 'expectedVcaGroupId', 'replacementVcaGroupId'] as const;
const CREATE_GROUP_KEYS = ['name', 'trackIds', 'vcaGroupId'] as const;
const ASSIGN_KEYS = ['trackId', 'vcaGroupId'] as const;
const REMOVE_KEYS = ['trackId'] as const;
const SET_GAIN_FIELD_KEYS = ['gain', 'gainDb', 'deltaDb'] as const;

type VcaGroupSnapshot = {
    readonly id: string;
    readonly name: string;
    readonly gain: number;
    readonly muted: boolean;
    readonly trackIds: readonly string[];
};

type GroupPlacement = { readonly group: VcaGroupSnapshot; readonly index: number } | null;

type GroupRowPatch = {
    readonly groupId: string;
    readonly expected: GroupPlacement;
    readonly replacement: GroupPlacement;
};

type GroupGainPatch = {
    readonly groupId: string;
    readonly expectedGain: number;
    readonly replacementGain: number;
};

type GroupMembershipPatch = {
    readonly groupId: string;
    readonly trackId: string;
    readonly expectedIndices: readonly number[];
    readonly replacementIndices: readonly number[];
};

type TrackMembershipPatch = {
    readonly trackId: string;
    readonly expectedVcaGroupId: string | null;
    readonly replacementVcaGroupId: string | null;
};

type RestoreLegacyVcaStatePayload = {
    readonly groupRows: readonly GroupRowPatch[];
    readonly groupGains: readonly GroupGainPatch[];
    readonly groupMemberships: readonly GroupMembershipPatch[];
    readonly trackMemberships: readonly TrackMembershipPatch[];
};

type SetGainField = (typeof SET_GAIN_FIELD_KEYS)[number];

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isValidVcaGain(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= VCA_MAX_GAIN;
}

function isDenseArray(value: unknown): value is unknown[] {
    return Array.isArray(value) && Object.keys(value).length === value.length;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    const ownKeys = Object.keys(value);
    return ownKeys.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isUniqueNonEmptyStringArray(value: unknown): value is string[] {
    if (!isDenseArray(value)) {
        return false;
    }
    const seen = new Set<string>();
    for (const item of value) {
        if (!isNonEmptyString(item) || seen.has(item)) {
            return false;
        }
        seen.add(item);
    }
    return true;
}

function isStrictlyAscendingIndices(value: unknown): value is number[] {
    if (!isDenseArray(value)) {
        return false;
    }
    let previous = -1;
    for (const item of value) {
        if (!isNonNegativeSafeInteger(item) || item <= previous) {
            return false;
        }
        previous = item;
    }
    return true;
}

function isValidVcaGroup(value: unknown, expectedId: string): value is VcaGroupSnapshot {
    return (
        isRecord(value) &&
        hasExactKeys(value, VCA_GROUP_KEYS) &&
        value.id === expectedId &&
        typeof value.name === 'string' &&
        isValidVcaGain(value.gain) &&
        typeof value.muted === 'boolean' &&
        isUniqueNonEmptyStringArray(value.trackIds)
    );
}

function isValidGroupPlacement(value: unknown, expectedId: string): value is GroupPlacement {
    if (value === null) {
        return true;
    }
    return (
        isRecord(value) &&
        hasExactKeys(value, GROUP_PLACEMENT_KEYS) &&
        isNonNegativeSafeInteger(value.index) &&
        isValidVcaGroup(value.group, expectedId)
    );
}

function isValidGroupRows(value: unknown): value is GroupRowPatch[] {
    if (!isDenseArray(value)) {
        return false;
    }
    const seenGroupIds = new Set<string>();
    for (const item of value) {
        if (!isRecord(item) || !hasExactKeys(item, GROUP_ROW_KEYS) || !isNonEmptyString(item.groupId)) {
            return false;
        }
        if (seenGroupIds.has(item.groupId)) {
            return false;
        }
        if (
            !isValidGroupPlacement(item.expected, item.groupId) ||
            !isValidGroupPlacement(item.replacement, item.groupId) ||
            valuesEqual(item.expected, item.replacement)
        ) {
            return false;
        }
        seenGroupIds.add(item.groupId);
    }
    return true;
}

function isValidGroupGains(value: unknown): value is GroupGainPatch[] {
    if (!isDenseArray(value)) {
        return false;
    }
    const seenGroupIds = new Set<string>();
    for (const item of value) {
        if (!isRecord(item) || !hasExactKeys(item, GROUP_GAIN_KEYS) || !isNonEmptyString(item.groupId)) {
            return false;
        }
        if (seenGroupIds.has(item.groupId)) {
            return false;
        }
        if (
            !isValidVcaGain(item.expectedGain) ||
            !isValidVcaGain(item.replacementGain) ||
            Object.is(item.expectedGain, item.replacementGain)
        ) {
            return false;
        }
        seenGroupIds.add(item.groupId);
    }
    return true;
}

function isValidGroupMembershipItem(item: unknown): item is GroupMembershipPatch {
    return (
        isRecord(item) &&
        hasExactKeys(item, GROUP_MEMBERSHIP_KEYS) &&
        isNonEmptyString(item.groupId) &&
        isNonEmptyString(item.trackId) &&
        isStrictlyAscendingIndices(item.expectedIndices) &&
        isStrictlyAscendingIndices(item.replacementIndices) &&
        !valuesEqual(item.expectedIndices, item.replacementIndices)
    );
}

function isValidGroupMemberships(value: unknown): value is GroupMembershipPatch[] {
    if (!isDenseArray(value)) {
        return false;
    }
    const seenPairs = new Map<string, Set<string>>();
    for (const item of value) {
        if (!isValidGroupMembershipItem(item)) {
            return false;
        }
        let tracksForGroup = seenPairs.get(item.groupId);
        if (tracksForGroup?.has(item.trackId)) {
            return false;
        }
        if (!tracksForGroup) {
            tracksForGroup = new Set<string>();
            seenPairs.set(item.groupId, tracksForGroup);
        }
        tracksForGroup.add(item.trackId);
    }
    return true;
}

function isNullableNonEmptyString(value: unknown): value is string | null {
    return value === null || isNonEmptyString(value);
}

function isValidTrackMemberships(value: unknown): value is TrackMembershipPatch[] {
    if (!isDenseArray(value)) {
        return false;
    }
    const seenTrackIds = new Set<string>();
    for (const item of value) {
        if (!isRecord(item) || !hasExactKeys(item, TRACK_MEMBERSHIP_KEYS) || !isNonEmptyString(item.trackId)) {
            return false;
        }
        if (seenTrackIds.has(item.trackId)) {
            return false;
        }
        if (
            !isNullableNonEmptyString(item.expectedVcaGroupId) ||
            !isNullableNonEmptyString(item.replacementVcaGroupId) ||
            item.expectedVcaGroupId === item.replacementVcaGroupId
        ) {
            return false;
        }
        seenTrackIds.add(item.trackId);
    }
    return true;
}

export function isRestoreLegacyVcaStatePayload(payload: unknown): payload is RestoreLegacyVcaStatePayload {
    if (!isRecord(payload) || !hasExactKeys(payload, RESTORE_KEYS)) {
        return false;
    }
    if (
        !isValidGroupRows(payload.groupRows) ||
        !isValidGroupGains(payload.groupGains) ||
        !isValidGroupMemberships(payload.groupMemberships) ||
        !isValidTrackMemberships(payload.trackMemberships)
    ) {
        return false;
    }
    return (
        payload.groupRows.length > 0 ||
        payload.groupGains.length > 0 ||
        payload.groupMemberships.length > 0 ||
        payload.trackMemberships.length > 0
    );
}

function invertRestoreLegacyVcaStatePayload(payload: RestoreLegacyVcaStatePayload): RestoreLegacyVcaStatePayload {
    return {
        groupRows: payload.groupRows.map((patch) => ({
            groupId: patch.groupId,
            expected: patch.replacement,
            replacement: patch.expected,
        })),
        groupGains: payload.groupGains.map((patch) => ({
            groupId: patch.groupId,
            expectedGain: patch.replacementGain,
            replacementGain: patch.expectedGain,
        })),
        groupMemberships: payload.groupMemberships.map((patch) => ({
            groupId: patch.groupId,
            trackId: patch.trackId,
            expectedIndices: [...patch.replacementIndices],
            replacementIndices: [...patch.expectedIndices],
        })),
        trackMemberships: payload.trackMemberships.map((patch) => ({
            trackId: patch.trackId,
            expectedVcaGroupId: patch.replacementVcaGroupId,
            replacementVcaGroupId: patch.expectedVcaGroupId,
        })),
    };
}

function extractLegacyVcaPair(entry: HandlerSessionActionEntry): RestoreLegacyVcaStatePayload | null {
    const { inverseAction, redoAction } = entry;
    if (
        inverseAction?.type !== 'restoreLegacyVcaState' ||
        redoAction?.type !== 'restoreLegacyVcaState' ||
        !isRestoreLegacyVcaStatePayload(inverseAction.payload) ||
        !isRestoreLegacyVcaStatePayload(redoAction.payload)
    ) {
        return null;
    }
    if (!valuesEqual(redoAction.payload, invertRestoreLegacyVcaStatePayload(inverseAction.payload))) {
        return null;
    }
    return inverseAction.payload;
}

const SET_GAIN_ALLOWED_KEYS = ['vcaGroupId', ...SET_GAIN_FIELD_KEYS] as const;

function parseSetVcaGainField(payload: Record<string, unknown>): { field: SetGainField; value: number } | null {
    const keys = Object.keys(payload);
    if (!keys.every((key) => (SET_GAIN_ALLOWED_KEYS as readonly string[]).includes(key))) {
        return null;
    }
    if (!isNonEmptyString(payload.vcaGroupId)) {
        return null;
    }
    const statedFields = SET_GAIN_FIELD_KEYS.filter((key) => payload[key] !== undefined);
    if (statedFields.length !== 1) {
        return null;
    }
    const fieldKey = statedFields[0];
    if (!fieldKey) {
        return null;
    }
    const value = payload[fieldKey];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return null;
    }
    return { field: fieldKey, value };
}

function isOrderedSubsequence(candidate: readonly string[], source: readonly string[]): boolean {
    let cursor = 0;
    for (const item of source) {
        if (candidate[cursor] === item) {
            cursor += 1;
        }
    }
    return cursor === candidate.length;
}

function resolveExpectedVcaGain(
    levelField: { field: SetGainField; value: number },
    replacementGain: number
): number | null {
    const resolved = resolveLevelFields(
        {
            linear: levelField.field === 'gain' ? levelField.value : undefined,
            absoluteDb: levelField.field === 'gainDb' ? levelField.value : undefined,
            deltaDb: levelField.field === 'deltaDb' ? levelField.value : undefined,
        },
        replacementGain,
        VCA_LEVEL_LAW
    );
    if (!resolved.ok) {
        return null;
    }
    return Math.max(0, Math.min(VCA_MAX_GAIN, resolved.linear));
}

function extractSingleGroupGainPatch(entry: HandlerSessionActionEntry, vcaGroupId: string): GroupGainPatch | null {
    const inverse = extractLegacyVcaPair(entry);
    if (!inverse || inverse.groupGains.length !== 1) {
        return null;
    }
    const hasOtherPatches =
        inverse.groupRows.length > 0 || inverse.groupMemberships.length > 0 || inverse.trackMemberships.length > 0;
    const patch = inverse.groupGains[0];
    if (hasOtherPatches || !patch || patch.groupId !== vcaGroupId) {
        return null;
    }
    return patch;
}

export function isSetVcaGainSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (entry.action.type !== 'setVcaGain' || !isRecord(entry.action.payload)) {
        return false;
    }
    const levelField = parseSetVcaGainField(entry.action.payload);
    if (!levelField) {
        return false;
    }
    const patch = extractSingleGroupGainPatch(entry, entry.action.payload.vcaGroupId);
    if (!patch) {
        return false;
    }
    const expectedClamped = resolveExpectedVcaGain(levelField, patch.replacementGain);
    return (
        expectedClamped !== null &&
        Object.is(patch.expectedGain, expectedClamped) &&
        !Object.is(patch.replacementGain, expectedClamped)
    );
}

function createdGroupMatchesAction(
    created: VcaGroupSnapshot,
    name: string,
    vcaGroupId: string,
    trackIds: readonly string[]
): boolean {
    const deduplicatedTrackIds = [...new Set(trackIds)];
    return (
        created.id === vcaGroupId &&
        created.name === name &&
        Object.is(created.gain, 1) &&
        created.muted === false &&
        isOrderedSubsequence(created.trackIds, deduplicatedTrackIds)
    );
}

function createVcaPatchesMatch(
    inverse: RestoreLegacyVcaStatePayload,
    vcaGroupId: string,
    validTrackIds: ReadonlySet<string>
): boolean {
    const membershipsValid = inverse.groupMemberships.every(
        (patch) =>
            patch.groupId !== vcaGroupId &&
            validTrackIds.has(patch.trackId) &&
            patch.expectedIndices.length === 0 &&
            patch.replacementIndices.length > 0
    );
    const trackMembershipsValid = inverse.trackMemberships.every(
        (patch) =>
            validTrackIds.has(patch.trackId) &&
            patch.expectedVcaGroupId === vcaGroupId &&
            patch.replacementVcaGroupId !== vcaGroupId
    );
    return membershipsValid && trackMembershipsValid;
}

function parseCreateVcaGroupPayload(
    action: HandlerSessionActionEntry['action']
): { name: string; trackIds: string[]; vcaGroupId: string } | null {
    if (
        action.type !== 'createVcaGroup' ||
        !isRecord(action.payload) ||
        !hasExactKeys(action.payload, CREATE_GROUP_KEYS)
    ) {
        return null;
    }
    const { name, trackIds, vcaGroupId } = action.payload;
    if (
        typeof name !== 'string' ||
        !isNonEmptyString(vcaGroupId) ||
        !isDenseArray(trackIds) ||
        !trackIds.every(isNonEmptyString)
    ) {
        return null;
    }
    return { name, trackIds, vcaGroupId };
}

export function isCreateVcaGroupSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const parsed = parseCreateVcaGroupPayload(entry.action);
    const inverse = extractLegacyVcaPair(entry);
    if (!parsed || !inverse || inverse.groupGains.length > 0 || inverse.groupRows.length !== 1) {
        return false;
    }
    const row = inverse.groupRows[0];
    if (!row || row.groupId !== parsed.vcaGroupId || row.replacement !== null || row.expected === null) {
        return false;
    }
    if (!createdGroupMatchesAction(row.expected.group, parsed.name, parsed.vcaGroupId, parsed.trackIds)) {
        return false;
    }
    return createVcaPatchesMatch(inverse, parsed.vcaGroupId, new Set(row.expected.group.trackIds));
}

function extractMembershipOnlyPair(entry: HandlerSessionActionEntry): RestoreLegacyVcaStatePayload | null {
    const inverse = extractLegacyVcaPair(entry);
    if (!inverse || inverse.groupRows.length > 0 || inverse.groupGains.length > 0) {
        return null;
    }
    if (inverse.groupMemberships.length === 0 && inverse.trackMemberships.length === 0) {
        return null;
    }
    if (inverse.trackMemberships.length > 1) {
        return null;
    }
    return inverse;
}

function isAssignMembershipPatchValid(patch: GroupMembershipPatch, trackId: string, vcaGroupId: string): boolean {
    if (patch.trackId !== trackId) {
        return false;
    }
    if (patch.groupId === vcaGroupId) {
        return patch.expectedIndices.length === 1;
    }
    return patch.expectedIndices.length === 0 && patch.replacementIndices.length > 0;
}

function isAssignTrackPatchValid(
    trackPatch: TrackMembershipPatch | undefined,
    trackId: string,
    vcaGroupId: string
): boolean {
    if (trackPatch === undefined) {
        return true;
    }
    return (
        trackPatch.trackId === trackId &&
        trackPatch.expectedVcaGroupId === vcaGroupId &&
        trackPatch.replacementVcaGroupId !== vcaGroupId
    );
}

export function isAssignToVcaSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action } = entry;
    if (action.type !== 'assignToVca' || !isRecord(action.payload) || !hasExactKeys(action.payload, ASSIGN_KEYS)) {
        return false;
    }
    const { trackId, vcaGroupId } = action.payload;
    const inverse = extractMembershipOnlyPair(entry);
    if (!isNonEmptyString(trackId) || !isNonEmptyString(vcaGroupId) || !inverse) {
        return false;
    }
    return (
        inverse.groupMemberships.every((patch) => isAssignMembershipPatchValid(patch, trackId, vcaGroupId)) &&
        isAssignTrackPatchValid(inverse.trackMemberships[0], trackId, vcaGroupId)
    );
}

function isRemoveTrackPatchValid(trackPatch: TrackMembershipPatch | undefined, trackId: string): boolean {
    if (trackPatch === undefined) {
        return true;
    }
    return (
        trackPatch.trackId === trackId &&
        trackPatch.expectedVcaGroupId === null &&
        isNonEmptyString(trackPatch.replacementVcaGroupId)
    );
}

export function isRemoveFromVcaSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action } = entry;
    if (action.type !== 'removeFromVca' || !isRecord(action.payload) || !hasExactKeys(action.payload, REMOVE_KEYS)) {
        return false;
    }
    const { trackId } = action.payload;
    const inverse = extractMembershipOnlyPair(entry);
    if (!isNonEmptyString(trackId) || !inverse) {
        return false;
    }
    const membershipsValid = inverse.groupMemberships.every(
        (patch) =>
            patch.trackId === trackId && patch.expectedIndices.length === 0 && patch.replacementIndices.length > 0
    );
    return membershipsValid && isRemoveTrackPatchValid(inverse.trackMemberships[0], trackId);
}
