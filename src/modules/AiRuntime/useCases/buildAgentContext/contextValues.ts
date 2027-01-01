export const MAX_CONTEXT_TARGETS = 64;
/** How many of each brief intent field a request reads, newest kept; the rest are counted. */
export const MAX_BRIEF_ENTRIES_PER_FIELD = 32;
export const MAX_VALIDATION_FAILURES = 16;
export const MAX_SELECTED_CLIPS = 16;
export const MAX_IMPORTED_STRING_LENGTH = 512;
export const MAX_RECEIPTS = 16;
export const MAX_MEASUREMENTS = 16;
/** The rejection fragment quotes provider output back to it; it stays small and trust-labeled. */
export const MAX_REJECTION_FRAGMENT_LENGTH = 512;
export const MAX_REJECTION_CANDIDATES = 8;
/**
 * The characters the capability data may take in `capability_schemas`, hosted and local alike.
 * Both copies are bounded at whole capability entries, never a character slice: a cut mid-value
 * would only hand the model malformed JSON it cannot parse. Entries that cannot fit whole are
 * omitted whole and named — in the hosted copy's sibling `omittedCapabilityNames` field, whose
 * full capability data still rides the hosted project_context, and in the local message's
 * `context_omissions` — so the worst case is an empty object plus the full omission list.
 */
export const MAX_AVAILABLE_CAPABILITIES_LENGTH = 8_192;
/**
 * What a local model reads when the capped sections left part of the project out. The hosted
 * project context restates everything; the local one restates none of it, so the model is told
 * where the rest is.
 */
export const PROJECT_SECTION_OMISSIONS = `untrusted_project_data lists at most ${String(MAX_CONTEXT_TARGETS)} tracks, ${String(MAX_SELECTED_CLIPS)} clips and ${String(MAX_CONTEXT_TARGETS)} sends on each, and ${String(MAX_CONTEXT_TARGETS)} sections and automation lanes, and its omitted counts and targetCount say what it left out; read the rest with project.query.`;

function stableJson(value: unknown): string {
    return JSON.stringify(value);
}

function boundedTo(value: string, maxLength: number): { value: string; truncated: boolean } {
    return { value: value.slice(0, maxLength), truncated: value.length > maxLength };
}

function boundedString(value: string): { value: string; truncated: boolean } {
    return boundedTo(value, MAX_IMPORTED_STRING_LENGTH);
}

function optionalFields<Fields extends object>(include: boolean, fields: Fields): Partial<Fields> {
    if (!include) {
        return {};
    }
    return fields;
}

export const buildAgentContextValueFunctions = {
    stableJson,
    boundedTo,
    boundedString,
    optionalFields,
} as const;
