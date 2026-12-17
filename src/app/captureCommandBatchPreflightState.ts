import { getProjectContext } from '#/modules/AiRuntime/useCases';
import { trackStore } from '#/modules/Arrangement/stores';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import { compileAudioGraphTopology } from '#/modules/AudioEngine/useCases';
import { getAssetTransfer } from '#/modules/Collaboration/useCases';
import { captureCommandTargetFingerprints } from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import { captureProjectIdentity, DOC_PREFIX_ROOT, getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { DEVICE_TYPE_IDS } from '#/utils/nativeDspDeviceTypes';

type CaptureCommandBatchPreflightStateInput = {
    assetReferences: readonly { assetHash?: string; audioBufferId?: string }[];
    projectDocument?: Readonly<Record<string, unknown>>;
    targetIds: readonly string[];
};

type CaptureAgentProjectInspectionStateInput = {
    projectDocument: Readonly<Record<string, unknown>>;
    targetIds: readonly string[];
};

function hasUniqueNonEmptyIds(values: readonly { id: string }[]): boolean {
    return (
        values.every((value) => value.id.length > 0) && new Set(values.map((value) => value.id)).size === values.length
    );
}

function projectInvariantsAreValid(context: ReturnType<typeof getProjectContext>): boolean {
    const tracks = context.tracks;
    if (!hasUniqueNonEmptyIds(tracks)) {
        return false;
    }
    const trackIds = new Set(tracks.map((track) => track.id));
    const clips = tracks.flatMap((track) => track.clips);
    const devices = tracks.flatMap((track) => track.devices);
    if (!hasUniqueNonEmptyIds(clips) || !hasUniqueNonEmptyIds(devices)) {
        return false;
    }
    const clipIds = new Set(clips.map((clip) => clip.id));
    const deviceOwners = new Map<string, string>();
    for (const track of tracks) {
        if (!Number.isFinite(track.gain) || !Number.isFinite(track.pan)) {
            return false;
        }
        for (const device of track.devices) {
            deviceOwners.set(device.id, track.id);
        }
        if (
            track.outputId &&
            track.outputId !== 'master' &&
            track.outputId !== 'hw_out' &&
            !trackIds.has(track.outputId)
        ) {
            return false;
        }
        if (track.sends?.some((send) => !trackIds.has(send.busId))) {
            return false;
        }
    }
    if (
        clips.some(
            (clip) =>
                !Number.isFinite(clip.startBeat) ||
                !Number.isFinite(clip.endBeat) ||
                clip.startBeat < 0 ||
                clip.endBeat < clip.startBeat
        )
    ) {
        return false;
    }
    if (
        context.sidechainRoutes?.some(
            (route) =>
                !trackIds.has(route.sourceTrackId) ||
                !trackIds.has(route.targetTrackId) ||
                deviceOwners.get(route.targetDeviceId) !== route.targetTrackId
        )
    ) {
        return false;
    }
    if (
        context.automationLanes?.some(
            (lane) => !trackIds.has(lane.trackId) || (lane.clipId !== undefined && !clipIds.has(lane.clipId))
        )
    ) {
        return false;
    }
    if (
        context.sections?.some(
            (section) =>
                !Number.isFinite(section.startBeat) ||
                !Number.isFinite(section.endBeat) ||
                section.startBeat < 0 ||
                section.endBeat <= section.startBeat
        )
    ) {
        return false;
    }
    return context.vcaGroups?.every((group) => group.trackIds.every((trackId) => trackIds.has(trackId))) ?? true;
}

function recordId(id: unknown, ids: Set<string>, duplicates: Set<string>): void {
    if (typeof id !== 'string' || id.length === 0) {
        return;
    }
    if (ids.has(id)) {
        duplicates.add(id);
    }
    ids.add(id);
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | null {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return null;
    }
    return value as Readonly<Record<string, unknown>>;
}

/** `EACH` steps into every item of an array or every value of a record. */
const EACH = Symbol('each');
const ACTIVE_ALTERNATIVE = Symbol('active alternative');

type IdScopeStep =
    | string
    | typeof EACH
    | typeof ACTIVE_ALTERNATIVE
    | { key: string; ownerType: string }
    | { key: 'alternatives'; activeAlternative: true };

type IdScopeDeclaration = {
    /** Path to each scope root from the enclosing namespace's root: the root document, or the parent scope's root. */
    readonly path: readonly IdScopeStep[];
    /** Each scope root's own `id` must also stay unique across this declaration's scopes. */
    readonly scopeIdsUniqueAcrossScopes: boolean;
    /** Scopes declared from this scope's root, scanned inside it the same way. */
    readonly nestedScopes: readonly IdScopeDeclaration[];
    readonly reason: string;
};

const TAKE_SOURCE_SCOPE: IdScopeDeclaration = {
    path: ['takeLanes', 'lanes', EACH, 'takes', EACH, 'midiSource'],
    scopeIdsUniqueAcrossScopes: false,
    nestedScopes: [],
    reason: "A re-key freezes the clip's original MIDI rows, ids included, on every fragment's take; original-row replacement addresses those rows by id (#5051).",
};

const ACTIVE_ALTERNATIVE_CLIPS_SCOPE: IdScopeDeclaration = {
    path: ['tracks', 'tracks', EACH, { key: 'alternatives', activeAlternative: true }, ACTIVE_ALTERNATIVE, 'clips'],
    scopeIdsUniqueAcrossScopes: false,
    nestedScopes: [],
    reason: 'The active alternative retains a stale snapshot of live clip identities (#8460).',
};

const TOASTER_KIT_SCOPE: IdScopeDeclaration = {
    path: [
        'tracks',
        'tracks',
        EACH,
        'devices',
        EACH,
        { key: 'deviceState', ownerType: DEVICE_TYPE_IDS.toaster },
        'data',
        'kit',
        'patterns',
    ],
    scopeIdsUniqueAcrossScopes: false,
    nestedScopes: [],
    reason: 'Each Toaster owns its kit pattern IDs. New kits and factory kits on different devices reuse A1.',
};

/**
 * Subtrees that repeat ids by design. Each scope root is scanned in a fresh
 * namespace of its own, so a repeated id inside one scope is still reported;
 * every id outside these roots stays in the one global namespace.
 */
const INDEPENDENT_ID_SCOPES: readonly IdScopeDeclaration[] = [
    {
        path: ['arrangements', 'arrangements', EACH],
        // `duplicateArrangement` remints only the snapshot id, and
        // `syncCurrentArrangementToStore` overwrites every snapshot sharing it.
        scopeIdsUniqueAcrossScopes: true,
        nestedScopes: [TAKE_SOURCE_SCOPE, TOASTER_KIT_SCOPE, ACTIVE_ALTERNATIVE_CLIPS_SCOPE],
        reason: 'An arrangement snapshot copies the tracks it arranges, ids included (#3032).',
    },
    {
        path: ['gainEnvelopes', 'envelopes', EACH, 'points'],
        scopeIdsUniqueAcrossScopes: false,
        nestedScopes: [],
        reason: 'Split and duplicate keep authored gain-point ids; edits address clipId plus pointId (#5064, #5812).',
    },
    {
        path: ['warpStates', 'states', EACH],
        scopeIdsUniqueAcrossScopes: false,
        nestedScopes: [],
        reason: 'Duplication, paste and Strip Silence copy warp-marker ids into each clip-local warp state (#5570).',
    },
    {
        path: ['chordTrack', 'migrationBase'],
        scopeIdsUniqueAcrossScopes: false,
        nestedScopes: [],
        reason: 'The chord slot keeps its first-written state as its merge base, event ids included (#606).',
    },
    TAKE_SOURCE_SCOPE,
    TOASTER_KIT_SCOPE,
    ACTIVE_ALTERNATIVE_CLIPS_SCOPE,
];

/** A declared scope part-way matched: the path steps still to take below the current node. */
type PendingScope = {
    readonly declaration: IdScopeDeclaration;
    readonly remainingPath: IdScopeDeclaration['path'];
    readonly activeAlternativeId?: string;
};

type FoundScope = {
    readonly declaration: IdScopeDeclaration;
    readonly root: unknown;
};

type IdNamespace = {
    readonly ids: Set<string>;
    readonly visited: WeakSet<object>;
    readonly foundScopes: FoundScope[];
};

function matchesScopeStep(
    step: IdScopeStep | undefined,
    key: string | null,
    owner?: Readonly<Record<string, unknown>>
): boolean {
    if (step === EACH || (key !== null && step === key)) {
        return true;
    }
    return typeof step === 'object' && 'ownerType' in step && step.key === key && owner?.type === step.ownerType;
}

function advanceScope(
    scope: PendingScope,
    key: string | null,
    owner?: Readonly<Record<string, unknown>>
): PendingScope | null {
    const [step, ...remainingPath] = scope.remainingPath;
    if (typeof step === 'object' && 'activeAlternative' in step) {
        const activeId = owner?.activeAlternativeId;
        if (step.key !== key || typeof activeId !== 'string' || activeId.length === 0) {
            return null;
        }
        return { declaration: scope.declaration, remainingPath, activeAlternativeId: activeId };
    }
    if (!matchesScopeStep(step, key, owner)) {
        return null;
    }
    return { ...scope, remainingPath };
}

/** The scopes still matching after one step down: `key` for a record value, `null` for an array item. */
function advancePendingScopes(
    pending: readonly PendingScope[],
    key: string | null,
    owner?: Readonly<Record<string, unknown>>
): PendingScope[] {
    const advanced: PendingScope[] = [];
    for (const scope of pending) {
        const next = advanceScope(scope, key, owner);
        if (next) {
            advanced.push(next);
        }
    }
    return advanced;
}

function visitIdNamespaceChild(
    child: unknown,
    pending: readonly PendingScope[],
    namespace: IdNamespace,
    duplicates: Set<string>
): void {
    const completed = pending.find((scope) => scope.remainingPath.length === 0);
    if (completed && (completed.declaration !== ACTIVE_ALTERNATIVE_CLIPS_SCOPE || Array.isArray(child))) {
        namespace.foundScopes.push({ declaration: completed.declaration, root: child });
        return;
    }
    walkIdNamespace(child, pending, namespace, duplicates);
}

/**
 * Records every id under `value` into one namespace, setting aside each
 * declared scope root it reaches. A scope is recognised by its path from the
 * namespace root, never by object identity: inside a document change every
 * list read returns a fresh proxy, so no object reference names a subtree.
 */
function walkIdNamespace(
    value: unknown,
    pending: readonly PendingScope[],
    namespace: IdNamespace,
    duplicates: Set<string>
): void {
    if (typeof value !== 'object' || value === null || namespace.visited.has(value)) {
        return;
    }
    namespace.visited.add(value);
    if (Array.isArray(value)) {
        const itemScopes = advancePendingScopes(pending, null);
        const activeScope = pending.find((scope) => scope.remainingPath[0] === ACTIVE_ALTERNATIVE);
        for (const item of value) {
            if (activeScope && asRecord(item)?.id === activeScope.activeAlternativeId) {
                visitIdNamespaceChild(
                    item,
                    [...itemScopes, { ...activeScope, remainingPath: activeScope.remainingPath.slice(1) }],
                    namespace,
                    duplicates
                );
            } else {
                visitIdNamespaceChild(item, itemScopes, namespace, duplicates);
            }
        }
        return;
    }
    const record = value as Record<string, unknown>;
    recordId(record.id, namespace.ids, duplicates);
    for (const [key, child] of Object.entries(record)) {
        visitIdNamespaceChild(child, advancePendingScopes(pending, key, record), namespace, duplicates);
    }
}

/** Scans `root` as one namespace without its declared scopes, then each scope root in a namespace of its own. */
function scanScopedIdNamespace(root: unknown, scopes: readonly IdScopeDeclaration[], duplicates: Set<string>): void {
    const namespace: IdNamespace = { ids: new Set<string>(), visited: new WeakSet<object>(), foundScopes: [] };
    walkIdNamespace(
        root,
        scopes.map((declaration) => ({ declaration, remainingPath: declaration.path })),
        namespace,
        duplicates
    );
    for (const declaration of scopes) {
        const scopeIds = new Set<string>();
        for (const found of namespace.foundScopes) {
            if (found.declaration !== declaration) {
                continue;
            }
            if (declaration.scopeIdsUniqueAcrossScopes) {
                recordId(asRecord(found.root)?.id, scopeIds, duplicates);
            }
            scanScopedIdNamespace(found.root, declaration.nestedScopes, duplicates);
        }
    }
}

/**
 * The live projection's own fingerprint for every target the document backs,
 * reported beside the document fingerprint rather than folded into it. Approval
 * binding compares two live captures and wants both; `targets-unchanged`
 * compares a staged document against a live one, so a projection half there
 * would let a remote patch that never reached the staged document count as this
 * batch's own effect. Projection-only targets still establish no authority.
 */
function selectAdvertisedFingerprints(input: {
    advertised: Readonly<Record<string, string>>;
    document: Readonly<Record<string, string>>;
    targetIds: readonly string[];
}): Record<string, string> {
    return Object.fromEntries(
        input.targetIds.flatMap((targetId) => {
            const advertised = input.advertised[targetId];
            return advertised === undefined || input.document[targetId] === undefined ? [] : [[targetId, advertised]];
        })
    );
}

function addSystemTargetFingerprints(
    targetFingerprints: Record<string, string>,
    targetIds: readonly string[]
): Record<string, string> {
    const fingerprints = { ...targetFingerprints };
    const targets = new Set(targetIds);
    if (targets.has('master') && fingerprints.master === undefined) {
        fingerprints.master = 'system-output:master';
    }
    if (targets.has('hw_out')) {
        fingerprints.hw_out = 'system-output:hw_out';
    }
    return fingerprints;
}

function isValidOptionalField(
    record: Readonly<Record<string, unknown>>,
    key: string,
    validate: (value: unknown) => boolean
): boolean {
    return !Object.hasOwn(record, key) || validate(record[key]);
}

function isValidRawTransportSlot(value: unknown): boolean {
    const transport = asRecord(value);
    if (!transport) {
        return false;
    }
    const finite = (candidate: unknown) => typeof candidate === 'number' && Number.isFinite(candidate);
    const nonNegative = (candidate: unknown) => finite(candidate) && (candidate as number) >= 0;
    const boolean = (candidate: unknown) => typeof candidate === 'boolean';
    if (
        !isValidOptionalField(
            transport,
            'tempo',
            (candidate) => finite(candidate) && (candidate as number) >= 20 && (candidate as number) <= 300
        ) ||
        !isValidOptionalField(
            transport,
            'timeSignatureNumerator',
            (candidate) =>
                finite(candidate) &&
                Number.isInteger(candidate) &&
                (candidate as number) >= 1 &&
                (candidate as number) <= 32
        ) ||
        !isValidOptionalField(
            transport,
            'timeSignatureDenominator',
            (candidate) => candidate === 2 || candidate === 4 || candidate === 8 || candidate === 16
        ) ||
        !['isLooping', 'metronomeEnabled', 'punchInEnabled', 'countInEnabled', 'preRollEnabled'].every((key) =>
            isValidOptionalField(transport, key, boolean)
        ) ||
        !['loopStart', 'loopEnd', 'punchInBeat', 'punchOutBeat', 'masterGain'].every((key) =>
            isValidOptionalField(transport, key, nonNegative)
        ) ||
        !isValidOptionalField(
            transport,
            'metronomeVolume',
            (candidate) => finite(candidate) && (candidate as number) >= 0 && (candidate as number) <= 1
        ) ||
        !['countInBars', 'preRollBars'].every((key) =>
            isValidOptionalField(
                transport,
                key,
                (candidate) =>
                    finite(candidate) &&
                    Number.isInteger(candidate) &&
                    (candidate as number) >= 1 &&
                    (candidate as number) <= 8
            )
        )
    ) {
        return false;
    }
    const loopStart = typeof transport.loopStart === 'number' ? transport.loopStart : 0;
    const loopEnd = typeof transport.loopEnd === 'number' ? transport.loopEnd : 0;
    if (loopEnd < loopStart || (transport.isLooping === true && loopEnd <= loopStart)) {
        return false;
    }
    const punchInBeat = typeof transport.punchInBeat === 'number' ? transport.punchInBeat : 0;
    const punchOutBeat = typeof transport.punchOutBeat === 'number' ? transport.punchOutBeat : 16;
    return punchOutBeat > punchInBeat;
}

function getSlotRows(
    document: Readonly<Record<string, unknown>>,
    slotName: string,
    fieldName: string
): readonly unknown[] | null {
    const slotValue = document[slotName];
    if (slotValue === undefined) {
        return [];
    }
    const slot = asRecord(slotValue);
    return slot && Array.isArray(slot[fieldName]) ? slot[fieldName] : null;
}

function inspectStagedProjectDocument(document: Readonly<Record<string, unknown>>): {
    audioGraphValid: boolean;
    projectInvariantsValid: boolean;
} {
    const rawTracks = getSlotRows(document, 'tracks', 'tracks');
    const rawSidechainRoutes = getSlotRows(document, 'sidechainRoutes', 'routes');
    const rawAutomationLanes = getSlotRows(document, 'automation', 'lanes');
    const rawSections = getSlotRows(document, 'markers', 'sections');
    const rawVcaGroups = getSlotRows(document, 'vcaGroups', 'groups');
    if (!rawTracks || !rawSidechainRoutes || !rawAutomationLanes || !rawSections || !rawVcaGroups) {
        return { audioGraphValid: false, projectInvariantsValid: false };
    }

    const trackIds = new Set<string>();
    const clipIds = new Set<string>();
    const deviceOwners = new Map<string, string>();
    const tracks: Array<{
        devices: Array<{ id: string; type: string }>;
        id: string;
        kind: 'audio' | 'midi' | 'bus' | 'master' | 'folder' | 'vca';
        outputId?: string;
        sends: Array<{ busId: string; level: number }>;
    }> = [];
    let projectInvariantsValid = true;
    if (document.transport !== undefined && !isValidRawTransportSlot(document.transport)) {
        projectInvariantsValid = false;
    }
    for (const rawTrack of rawTracks) {
        const track = asRecord(rawTrack);
        if (
            !track ||
            typeof track.id !== 'string' ||
            track.id.length === 0 ||
            trackIds.has(track.id) ||
            (track.kind !== 'audio' &&
                track.kind !== 'midi' &&
                track.kind !== 'bus' &&
                track.kind !== 'master' &&
                track.kind !== 'folder' &&
                track.kind !== 'vca')
        ) {
            projectInvariantsValid = false;
            continue;
        }
        trackIds.add(track.id);
        if (!Number.isFinite(track.gain) || !Number.isFinite(track.pan)) {
            projectInvariantsValid = false;
        }
        const rawClips = Array.isArray(track.clips) ? track.clips : null;
        const rawDevices = Array.isArray(track.devices) ? track.devices : null;
        let rawSends: readonly unknown[] | null = [];
        if (track.sends !== undefined) {
            rawSends = Array.isArray(track.sends) ? track.sends : null;
        }
        if (!rawClips || !rawDevices || !rawSends) {
            projectInvariantsValid = false;
            continue;
        }
        for (const rawClip of rawClips) {
            const clip = asRecord(rawClip);
            if (
                !clip ||
                typeof clip.id !== 'string' ||
                clip.id.length === 0 ||
                clipIds.has(clip.id) ||
                !Number.isFinite(clip.startBeat) ||
                !Number.isFinite(clip.endBeat) ||
                (clip.startBeat as number) < 0 ||
                (clip.endBeat as number) < (clip.startBeat as number)
            ) {
                projectInvariantsValid = false;
                continue;
            }
            clipIds.add(clip.id);
        }
        const devices: Array<{ id: string; type: string }> = [];
        for (const rawDevice of rawDevices) {
            const device = asRecord(rawDevice);
            if (
                !device ||
                typeof device.id !== 'string' ||
                device.id.length === 0 ||
                typeof device.type !== 'string' ||
                deviceOwners.has(device.id)
            ) {
                projectInvariantsValid = false;
                continue;
            }
            deviceOwners.set(device.id, track.id);
            devices.push({ id: device.id, type: device.type });
        }
        const sends: Array<{ busId: string; level: number }> = [];
        for (const rawSend of rawSends) {
            const send = asRecord(rawSend);
            if (!send || typeof send.busId !== 'string' || send.busId.length === 0 || !Number.isFinite(send.level)) {
                projectInvariantsValid = false;
                continue;
            }
            sends.push({ busId: send.busId, level: send.level as number });
        }
        tracks.push({
            devices,
            id: track.id,
            kind: track.kind,
            ...(typeof track.outputId === 'string' ? { outputId: track.outputId } : {}),
            sends,
        });
    }

    const sidechainRoutes: Array<{ sourceTrackId: string; targetDeviceId: string; targetTrackId: string }> = [];
    for (const rawRoute of rawSidechainRoutes) {
        const route = asRecord(rawRoute);
        if (
            !route ||
            typeof route.sourceTrackId !== 'string' ||
            typeof route.targetTrackId !== 'string' ||
            typeof route.targetDeviceId !== 'string' ||
            !trackIds.has(route.sourceTrackId) ||
            !trackIds.has(route.targetTrackId) ||
            deviceOwners.get(route.targetDeviceId) !== route.targetTrackId
        ) {
            projectInvariantsValid = false;
            continue;
        }
        sidechainRoutes.push({
            sourceTrackId: route.sourceTrackId,
            targetDeviceId: route.targetDeviceId,
            targetTrackId: route.targetTrackId,
        });
    }
    for (const track of tracks) {
        if (
            (track.outputId &&
                track.outputId !== 'master' &&
                track.outputId !== 'hw_out' &&
                !trackIds.has(track.outputId)) ||
            track.sends.some((send) => !trackIds.has(send.busId))
        ) {
            projectInvariantsValid = false;
        }
    }
    for (const rawLane of rawAutomationLanes) {
        const lane = asRecord(rawLane);
        if (
            !lane ||
            typeof lane.trackId !== 'string' ||
            !trackIds.has(lane.trackId) ||
            (lane.clipId !== undefined && (typeof lane.clipId !== 'string' || !clipIds.has(lane.clipId)))
        ) {
            projectInvariantsValid = false;
        }
    }
    for (const rawSection of rawSections) {
        const section = asRecord(rawSection);
        if (
            !section ||
            !Number.isFinite(section.startBeat) ||
            !Number.isFinite(section.endBeat) ||
            (section.startBeat as number) < 0 ||
            (section.endBeat as number) <= (section.startBeat as number)
        ) {
            projectInvariantsValid = false;
        }
    }
    for (const rawGroup of rawVcaGroups) {
        const group = asRecord(rawGroup);
        if (
            !group ||
            !Array.isArray(group.trackIds) ||
            group.trackIds.some((trackId) => typeof trackId !== 'string' || !trackIds.has(trackId))
        ) {
            projectInvariantsValid = false;
        }
    }

    const audioGraph = projectInvariantsValid ? compileAudioGraphTopology({ tracks, sidechainRoutes }) : null;
    return {
        audioGraphValid: audioGraph?.status === 'compiled',
        projectInvariantsValid,
    };
}

/**
 * Duplicate ids across the project. Ids are globally unique except inside the
 * declared copy-by-design scopes (`INDEPENDENT_ID_SCOPES`), each scanned on its
 * own. A subtree that copies ids without a declaration is reported, because a
 * duplicate leaves the project repair-required: every edit and save refused.
 */
function findProjectDuplicateIds(document: Readonly<Record<string, unknown>>): Set<string> {
    const duplicateIds = new Set<string>();
    scanScopedIdNamespace(document, INDEPENDENT_ID_SCOPES, duplicateIds);
    return duplicateIds;
}

function captureProjectDocumentInspectionState(input: CaptureAgentProjectInspectionStateInput) {
    const duplicateIds = findProjectDuplicateIds(input.projectDocument);
    const inspection = inspectStagedProjectDocument(input.projectDocument);
    return {
        audioGraphValid: inspection.audioGraphValid,
        projectInvariantsValid: duplicateIds.size === 0 && inspection.projectInvariantsValid,
        targetFingerprints: captureCommandTargetFingerprints({
            document: input.projectDocument,
            targetIds: input.targetIds,
        }),
    };
}

export function captureCommandBatchPreflightState(input: CaptureCommandBatchPreflightStateInput) {
    const context = agentProjectRepairStateStore.value ? null : getProjectContext();
    const projectDoc = input.projectDocument ?? getCrdtDoc(DOC_PREFIX_ROOT);
    if (!projectDoc) {
        // No document means no document-backed authority: fail closed so the batch
        // is rejected instead of approved against an absent project.
        return {
            advertisedTargetFingerprints: {},
            audioGraphValid: false,
            availableAssetHashes: [],
            availableAudioBufferIds: [],
            lockedRanges: [],
            projectId: captureProjectIdentity(),
            projectInvariantsValid: false,
            targetFingerprints: addSystemTargetFingerprints({}, input.targetIds),
        };
    }
    const documentInspection = captureProjectDocumentInspectionState({
        projectDocument: projectDoc,
        targetIds: input.targetIds,
    });
    const advertisedTargetFingerprints = selectAdvertisedFingerprints({
        advertised: context
            ? captureCommandTargetFingerprints({ document: { projectContext: context }, targetIds: input.targetIds })
            : {},
        document: documentInspection.targetFingerprints,
        targetIds: input.targetIds,
    });
    const targetFingerprints = addSystemTargetFingerprints(documentInspection.targetFingerprints, input.targetIds);
    const tracks = (context?.tracks ?? []).map((track) => ({
        devices: track.devices.map((device) => ({ id: device.id, type: device.type })),
        id: track.id,
        kind: track.kind,
        outputId: track.outputId,
        sends: (track.sends ?? []).map((send) => ({ busId: send.busId, level: send.level })),
    }));
    const sidechainRoutes = (context?.sidechainRoutes ?? []).map((route) => ({
        sourceTrackId: route.sourceTrackId,
        targetDeviceId: route.targetDeviceId,
        targetTrackId: route.targetTrackId,
    }));
    const currentClipAssetHashes = new Set(
        (trackStore.value?.tracks ?? [])
            .flatMap((track) => track.clips)
            .filter((clip) => clip.audioBufferId && audioBufferCache.has(clip.audioBufferId))
            .flatMap((clip) => (clip.assetHash ? [clip.assetHash] : []))
    );
    const assetTransfer = getAssetTransfer();
    const assetHashes = [
        ...new Set(input.assetReferences.flatMap((reference) => (reference.assetHash ? [reference.assetHash] : []))),
    ];
    const audioBufferIds = [
        ...new Set(
            input.assetReferences.flatMap((reference) => (reference.audioBufferId ? [reference.audioBufferId] : []))
        ),
    ];
    let authoritativeAudioGraphValid = true;
    if (!input.projectDocument) {
        authoritativeAudioGraphValid = compileAudioGraphTopology({ tracks, sidechainRoutes }).status === 'compiled';
    }
    let authoritativeProjectInvariantsValid = true;
    if (!input.projectDocument) {
        authoritativeProjectInvariantsValid = context ? projectInvariantsAreValid(context) : false;
    }

    return {
        advertisedTargetFingerprints,
        audioGraphValid: documentInspection.audioGraphValid && authoritativeAudioGraphValid,
        availableAssetHashes: assetHashes.filter(
            (assetHash) => currentClipAssetHashes.has(assetHash) || assetTransfer?.hasAsset(assetHash) === true
        ),
        availableAudioBufferIds: audioBufferIds.filter((audioBufferId) => audioBufferCache.has(audioBufferId)),
        lockedRanges: (context?.productionBrief?.locks ?? []).flatMap((lock) =>
            lock.scope.kind === 'range' ? [{ startBeat: lock.scope.startBeat, endBeat: lock.scope.endBeat }] : []
        ),
        projectId: captureProjectIdentity(),
        projectInvariantsValid: documentInspection.projectInvariantsValid && authoritativeProjectInvariantsValid,
        targetFingerprints,
    };
}

export function captureAgentProjectInspectionState(input: CaptureAgentProjectInspectionStateInput) {
    const inspection = captureProjectDocumentInspectionState(input);
    return {
        audioGraphValid: inspection.audioGraphValid,
        projectInvariantsValid: inspection.projectInvariantsValid,
        targetFingerprints: addSystemTargetFingerprints(inspection.targetFingerprints, input.targetIds),
    };
}
