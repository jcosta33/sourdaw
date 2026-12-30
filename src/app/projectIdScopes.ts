import { DEVICE_TYPE_IDS } from '#/utils/nativeDspDeviceTypes';

/** `EACH` steps into every item of an array or every value of a record. */
const EACH = Symbol('each');
export const ACTIVE_ALTERNATIVE = Symbol('active alternative');

type IdScopeStep =
    | string
    | typeof EACH
    | typeof ACTIVE_ALTERNATIVE
    | { key: string; ownerType: string }
    | { key: 'alternatives'; activeAlternative: true };

export type IdScopeDeclaration = {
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

const AUTOMATION_COMP_EVIDENCE_SCOPE: IdScopeDeclaration = {
    path: ['automation', 'lanes', EACH, 'writePassComp', 'editPoints'],
    scopeIdsUniqueAcrossScopes: false,
    nestedScopes: [],
    reason: 'Operation evidence retains the authored curve point identities independently of the active curve.',
};

const AUTOMATION_COMP_SOURCE_SCOPE: IdScopeDeclaration = {
    path: ['automation', 'lanes', EACH, 'writePassComp', 'passes', EACH, 'points'],
    scopeIdsUniqueAcrossScopes: false,
    nestedScopes: [],
    reason: 'Each recorded source retains its curve point identities independently of other source snapshots.',
};

export const ACTIVE_ALTERNATIVE_CLIPS_SCOPE: IdScopeDeclaration = {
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
export const INDEPENDENT_ID_SCOPES: readonly IdScopeDeclaration[] = [
    {
        path: ['arrangements', 'arrangements', EACH],
        // `duplicateArrangement` remints only the snapshot id, and
        // `syncCurrentArrangementToStore` overwrites every snapshot sharing it.
        scopeIdsUniqueAcrossScopes: true,
        nestedScopes: [
            TAKE_SOURCE_SCOPE,
            TOASTER_KIT_SCOPE,
            ACTIVE_ALTERNATIVE_CLIPS_SCOPE,
            AUTOMATION_COMP_EVIDENCE_SCOPE,
            AUTOMATION_COMP_SOURCE_SCOPE,
        ],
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
    {
        path: ['yeast', 'racks', EACH, 'processors'],
        scopeIdsUniqueAcrossScopes: false,
        nestedScopes: [],
        reason: 'Each Yeast device rack owns its processor IDs; commands address the rack and processor together.',
    },
    TAKE_SOURCE_SCOPE,
    TOASTER_KIT_SCOPE,
    ACTIVE_ALTERNATIVE_CLIPS_SCOPE,
    AUTOMATION_COMP_EVIDENCE_SCOPE,
    AUTOMATION_COMP_SOURCE_SCOPE,
];

/** A declared scope part-way matched: the path steps still to take below the current node. */
export type PendingScope = {
    readonly declaration: IdScopeDeclaration;
    readonly remainingPath: IdScopeDeclaration['path'];
    readonly activeAlternativeId?: string;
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
export function advancePendingScopes(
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
