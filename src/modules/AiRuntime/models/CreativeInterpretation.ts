import { isRecord } from '#/utils/structuralEquality';

import { type ProjectContext } from './ProjectContext';

export const CREATIVE_INTERPRETATION_TOOL_NAME = 'selectCreativeInterpretation';
export const PUBLIC_CREATIVE_INTERPRETATION_MAX_BYTES = 512;

/** Public musical reading only; never model reasoning or execution authority. */
export function isPublicCreativeInterpretation(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        value.trim().length > 0 &&
        new TextEncoder().encode(value).byteLength <= PUBLIC_CREATIVE_INTERPRETATION_MAX_BYTES
    );
}

type CreativeReadingReceipt = { toolName: string; status: string; data: unknown };

function readMatchingCreativeIntake(receipt: CreativeReadingReceipt, authorityIds?: readonly string[]) {
    if (
        receipt.toolName !== CREATIVE_INTERPRETATION_TOOL_NAME ||
        receipt.status !== 'success' ||
        !isRecord(receipt.data)
    ) {
        return null;
    }
    const { kind, authorityId, creativeInterpretation } = receipt.data;
    if (
        kind !== 'metric-intent' ||
        typeof authorityId !== 'string' ||
        authorityId.length === 0 ||
        (authorityIds !== undefined && !authorityIds.includes(authorityId))
    ) {
        return null;
    }
    return { authorityId, creativeInterpretation };
}

/** Read only a successfully admitted creative intake, never a receipt summary or request. */
export function readPublicCreativeInterpretation(
    receipts: readonly CreativeReadingReceipt[],
    authorityIds?: readonly string[]
): string | null {
    if (authorityIds !== undefined && new Set(authorityIds).size !== 1) {
        return null;
    }
    const candidates = new Map<string, Set<string>>();
    for (const receipt of receipts) {
        const data = readMatchingCreativeIntake(receipt, authorityIds);
        if (!data) {
            continue;
        }
        if (!isPublicCreativeInterpretation(data.creativeInterpretation)) {
            return null;
        }
        const readings = candidates.get(data.authorityId) ?? new Set<string>();
        readings.add(data.creativeInterpretation);
        candidates.set(data.authorityId, readings);
    }
    if (candidates.size !== 1) {
        return null;
    }
    const [readings] = candidates.values();
    return readings?.size === 1 ? ([...readings][0] ?? null) : null;
}

/**
 * `brief` asks to write the project's production brief rather than to change its sound: it selects no
 * target, dimension or slot, grants no write authority over the project, and only `brief.compile`
 * completes it.
 */
export type CreativeRequestMode = 'edit' | 'create' | 'read-only' | 'brief' | 'unresolved';

/**
 * Why a target was offered: the request named it (`explicit-reference`), named its role family
 * (`role-reference`), or named nothing and pointed at the selection (`contextual-selection`), or the
 * application offered every plannable source because a perceptual request leaves the choice to the
 * agent (`agent-decided`). Persisted authority carries it, so values are only ever added.
 */
export type CreativeTargetProvenance =
    'explicit-reference' | 'contextual-selection' | 'new-object-slot' | 'role-reference' | 'agent-decided';

/**
 * The edit dimensions a delegated request may hand over. These are Command effect dimensions rather
 * than a parallel vocabulary, so an admitted authority names the same thing the handlers say they
 * mutate. Models sit below use cases and cannot import that vocabulary here, so
 * `prepareCreativeInterpretationCatalog` binds this union to it and fails to compile if it drifts.
 */
export type CreativeEditDimension = 'processing' | 'midi-content' | 'arrangement';

export const CREATIVE_EDIT_DIMENSIONS: readonly CreativeEditDimension[] = ['processing', 'midi-content', 'arrangement'];

export type CreativeSelectionSnapshot = {
    trackId: string | null;
    clipId: string | null;
    clipIds: string[];
    activeView: ProjectContext['activeView'];
};

/**
 * The application's own record of what a delegated request was admitted to mean. Kept for backward
 * compatibility with persisted runs and codecs.
 */
export type CreativeRequestAuthority = Readonly<{
    schemaVersion: 1;
    authorityId: string;
    catalogId: string;
    requestDigest: string;
    revision: string;
    selection: Readonly<{
        trackId: string | null;
        clipId: string | null;
        clipIds: readonly string[];
        activeView: ProjectContext['activeView'];
    }>;
    mode: Exclude<CreativeRequestMode, 'unresolved'>;
    targets: readonly Readonly<{
        provenance: CreativeTargetProvenance;
        objectType: 'track' | 'clip' | 'clip-set';
        objectIds: readonly string[];
        parentTrackId: string | null;
    }>[];
    editDimensions: readonly CreativeEditDimension[];
    prohibitions: readonly Readonly<
        { kind: 'exclude-dimension'; dimension: CreativeEditDimension } | { kind: 'protect-object'; objectId: string }
    >[];
    creationSlots: readonly Readonly<{
        objectType: 'track' | 'clip' | 'notes' | 'device';
        parentObjectId: string | null;
        /** Present when the slot hangs under a track this batch creates, which no project id names. */
        parentCreatedObjectType?: 'track';
        budget: number;
    }>[];
    uncertainty: 'none' | 'artistic';
}>;

/**
 * The selection the catalog was published against. The bounded correction compares this snapshot
 * rather than the whole context: a track renamed mid-run does not change what the request delegated,
 * but a different selected object does.
 */
export function getCreativeSelectionSnapshot(context: ProjectContext): CreativeSelectionSnapshot {
    return {
        trackId: context.selectedTrackId,
        clipId: context.selectedClipId,
        clipIds: [...context.selectedClipIds],
        activeView: context.activeView,
    };
}
