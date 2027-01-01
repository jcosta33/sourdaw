import { DEFAULT_AGENT_RESOURCE_LIMITS } from '../AgentResourceLimits';
import { MAX_LLM_ACTIONS_PER_BATCH } from '../LlmActionLimits';

export const SEMANTIC_COMMAND_LIST_SCHEMA_VERSION = 1 as const;
export const SEMANTIC_COMMAND_LIST_MAX_ITEMS = 16;
/** The most commands one approved batch carries; a larger expansion runs as successive batches. */
export const SEMANTIC_COMMAND_LIST_MAX_COMMANDS = MAX_LLM_ACTIONS_PER_BATCH;
/**
 * The most targets one selector may resolve, and the most ids it may exclude. A set is the unit a
 * musician names ("every vocal track"), so it is bounded by what one request can reasonably name,
 * not by the per-batch command cap its expansion is later split under.
 */
export const SEMANTIC_COMMAND_LIST_MAX_SET_TARGETS = 128;
/**
 * The most commands one list may expand to across all of its successive batches. It is the default
 * run `maxCommands` budget, so a list the compiler admits is never one the run could not afford.
 */
export const SEMANTIC_COMMAND_LIST_MAX_EXPANDED_COMMANDS = DEFAULT_AGENT_RESOURCE_LIMITS.maxCommands;
export const SEMANTIC_COMMAND_LIST_MAX_REPEAT = 8;
/**
 * A creative request compiles into new tracks and clips, and every creation is an object the user
 * must inspect and undo. The bound is on expanded commands, so a `repeat` cannot smuggle a wider
 * creation batch past the item budget.
 */
export const SEMANTIC_COMMAND_LIST_MAX_CREATIONS = 12;
/**
 * The longest span a plan may give a clip the user never dimensioned. Sixty-four bars of common time
 * is a whole arrangement; past it a creative request is writing an object no musician asked for.
 */
export const SEMANTIC_CLIP_MAX_BEATS = 256;
/**
 * The furthest a plan may place a clip the user never positioned. A short clip parked past any
 * musical timeline is as unreviewable as an endless one, so position is bounded beside span.
 */
export const SEMANTIC_CLIP_MAX_END_BEAT = 4096;
export const SEMANTIC_COMMAND_LIST_MAX_JSON_DEPTH = 16;
export const SEMANTIC_COMMAND_LIST_MAX_JSON_NODES = SEMANTIC_COMMAND_LIST_MAX_ITEMS * 256;
/** The most predicates a `match.all` or `match.any` group may name. */
export const SEMANTIC_COMMAND_LIST_MAX_MATCH_PREDICATES = 8;

export const SEMANTIC_COMMAND_LIST_ENTITIES = [
    'track',
    'clip',
    'device',
    'automation-lane',
    'adjustment-layer',
] as const;

export const SEMANTIC_COMMAND_LIST_CONDITION_FIELDS = ['muted', 'locked', 'bypassed', 'enabled'] as const;

/**
 * The canonical-role families a `roleFamily` predicate or the shared resolver's role-family table
 * may name. Kept here, beside the rest of the selector vocabulary, because `services/` may import
 * `models/` but never a `useCases/` role table, and this is the one role vocabulary both the
 * selector schema and the shared resolver can legally read.
 */
export const SEMANTIC_COMMAND_LIST_ROLE_FAMILIES = [
    'drums',
    'vocal',
    'bass',
    'guitar',
    'keys',
    'bus',
    'master',
] as const;

export type SemanticCommandListEntity = (typeof SEMANTIC_COMMAND_LIST_ENTITIES)[number];
export type SemanticCommandListConditionField = (typeof SEMANTIC_COMMAND_LIST_CONDITION_FIELDS)[number];
export type SemanticCommandListRoleFamily = (typeof SEMANTIC_COMMAND_LIST_ROLE_FAMILIES)[number];

/**
 * A set predicate names exactly one of these facts about a candidate or its owning track — the
 * track itself when the candidate is a track, otherwise the track its `trackId` names. Compile-time
 * checks (predicate field count, role/section validity, entity compatibility) live in the compiler,
 * not here: this is only the closed structural shape.
 */
export type SemanticCommandListPredicate =
    | { role: string }
    | { roleFamily: SemanticCommandListRoleFamily }
    | { nameIncludes: string }
    | { tag: string }
    | { kind: string }
    | { hasDeviceType: string }
    | { isMuted: boolean }
    | { isFrozen: boolean }
    | { inSection: string };

/** At least one of `all`/`any` must be present and non-empty; both present means both hold. */
export type SemanticCommandListMatch = {
    all?: SemanticCommandListPredicate[];
    any?: SemanticCommandListPredicate[];
};

/** Exactly one of `exactly`/`maximum` is set: `exactly` demands a count, `maximum` bounds it. */
export type SemanticCommandListQuantity = { unit: 'targets'; exactly: number } | { unit: 'targets'; maximum: number };

export type SemanticCommandListSelector = {
    targetArgument: string;
    entity: SemanticCommandListEntity;
    where?: Partial<Record<'name' | 'kind' | 'type' | 'trackId', string>>;
    excludeIds?: string[];
    condition?: { field: SemanticCommandListConditionField; equals: boolean };
    match?: SemanticCommandListMatch;
    quantity: SemanticCommandListQuantity;
};

/**
 * Where one batch's targets sit inside the whole set a selector resolved, when that set expanded past
 * one batch. `setStableIds` is the whole set in resolution order and `offset` counts the members
 * earlier batches of the same run carried, so a replay can tell the members those batches changed
 * from members the project gained or lost since.
 */
export type BulkSetSlice = { setStableIds: string[]; offset: number };

/**
 * One fact of one candidate that an earlier batch of the same run wrote, with the value the
 * candidate held when the list was compiled and exactly what the run wrote to it: the value a
 * boolean fact was set to, or the entries an array fact gained. A later batch accepts the live fact
 * only while it is exactly the compiled value plus the run's own write, and then reads the candidate
 * with the compiled value restored; any other live value is an outside change and is read as it is.
 */
export type BulkSetRunWrittenFact =
    | {
          candidateId: string;
          field: 'muted' | 'locked' | 'bypassed' | 'ownerMuted';
          value: boolean | null;
          written: boolean;
      }
    | { candidateId: string; field: 'ownerDeviceTypes' | 'ownerTags'; value: string[] | null; added: string[] };

/** The selector fields a set slice re-resolves against the live project; its quantity is relaxed at replay. */
export type BulkSetReplaySelector = Omit<SemanticCommandListSelector, 'targetArgument' | 'quantity'>;

/**
 * One `match` selector a compiled batch carried, recording the exact selector fields
 * `ArbitraryCommandListSelectorEvidence.predicate` compiled plus the stable ids it resolved to at
 * that moment. Carried on the pending confirmation's approval snapshot so an approval-time project
 * change can re-resolve the same selector against the live project before rebinding the batch,
 * rather than trusting a fingerprint check that only covers ids already in the resolved set.
 *
 * `actionPositions` names the indexes, in the confirmation's `actions`, of every planned action the
 * record's own list item compiled to — not the indexes of every action touching one of `stableIds`,
 * which a different item's action can also touch. A subset re-preview keeps this record only when it
 * keeps every one of these positions, and rewrites them to the kept positions' new indexes; keeping
 * the record whenever the subset merely still touches `stableIds` would carry it forward for a subset
 * that dropped the item's own actions entirely but happened to keep another item touching the same ids.
 */
export type SemanticCommandListMatchSelectorRecord = {
    itemId: string;
    entity: SemanticCommandListEntity;
    where?: SemanticCommandListSelector['where'];
    /** Absent only for a `where`-only selector carried as one slice of a set larger than one batch. */
    match?: SemanticCommandListMatch;
    condition?: SemanticCommandListSelector['condition'];
    excludeIds?: string[];
    quantity: SemanticCommandListQuantity;
    stableIds: string[];
    actionPositions: number[];
    /** Present only when this batch carries one slice of a set larger than one batch. */
    slice?: BulkSetSlice;
    /** Facts the run's own earlier batches wrote, restored to their compiled values before replay. */
    runWrittenFacts?: BulkSetRunWrittenFact[];
};

export type SemanticCommandListItem = {
    id: string;
    name: string;
    arguments: Record<string, unknown>;
    selector?: SemanticCommandListSelector;
    repeat?: { count: number };
    dependsOn?: string[];
};

export type SemanticCommandListV1 = {
    schemaVersion: typeof SEMANTIC_COMMAND_LIST_SCHEMA_VERSION;
    items: SemanticCommandListItem[];
};
