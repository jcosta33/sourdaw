const SECTION_INTENT_PATTERN = /\b(add|create|remove|delete|rename)(?:\s+the|\s+a)?\s+section\b/giu;

export type SectionNameSlots = {
    /** The text that names the section: before the range, after it behind a label, or after a range-first intent. */
    nameSlot: string;
    /** The text after "to" or "as" that names a rename's new name, or null without one. */
    newNameText: string | null;
};

function readNewNameText(text: string): string | null {
    return /^\s+(?:to|as)\s+(.+?)\s*$/iu.exec(text)?.[1] ?? null;
}

/** A rename's "<old name> to <new name>" text split at its first "to" or "as". */
function splitRenameText(text: string): SectionNameSlots {
    const split = /^(.+?)\s+(?:to|as)\s+(.+?)\s*$/iu.exec(text);
    if (!split) {
        return { nameSlot: text, newNameText: null };
    }
    return { nameSlot: split[1] ?? text, newNameText: split[2] ?? null };
}

/**
 * The name and new-name text of the section request, read from the section intent nearest its beat
 * range: the last one before the range, else the first one after it. A request that names its section
 * right after the intent keeps the name before the range; one that gives the intent no name reads a
 * "named" or "called" label after the range.
 */
export function readSectionNameSlots(
    promptText: string,
    range: { startIndex: number; endIndex: number }
): SectionNameSlots | null {
    const intents = [...promptText.matchAll(SECTION_INTENT_PATTERN)];
    const before = intents.findLast((match) => match.index + match[0].length <= range.startIndex);
    const after = intents.find((match) => match.index >= range.endIndex);
    const intent = before ?? after;
    if (!intent) {
        return null;
    }
    const intentEnd = intent.index + intent[0].length;
    const renames = intent[1]?.toLowerCase() === 'rename';
    if (!before) {
        const rest = promptText.slice(intentEnd).trim();
        return renames ? splitRenameText(rest) : { nameSlot: rest, newNameText: null };
    }
    const nameSlot = promptText.slice(intentEnd, range.startIndex).trim();
    const suffix = promptText.slice(range.endIndex);
    const label = nameSlot.length === 0 ? /^\s+((?:named|called)\s+.+?)\s*$/iu.exec(suffix)?.[1] : undefined;
    if (label !== undefined) {
        return renames ? splitRenameText(label) : { nameSlot: label, newNameText: null };
    }
    return { nameSlot, newNameText: readNewNameText(suffix) };
}

type SectionRange = {
    endBeat: number;
    endIndex: number;
    startBeat: number;
    startIndex: number;
};

/** The one "from beat N to beat M" range a section request states outside quoted labels, or null. */
export function getSectionRangeFromPrompt(promptText: string): SectionRange | null {
    const withoutQuotedLabels = promptText.replaceAll(/"[^"]*"|'[^']*'|“[^”]*”|‘[^’]*’/gu, (quotedLabel) =>
        ' '.repeat(quotedLabel.length)
    );
    const matches = [
        ...withoutQuotedLabels.matchAll(
            /\bfrom\s+beat\s+([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s+(?:to|through)\s+beat\s+([+-]?(?:\d+(?:\.\d+)?|\.\d+))\b/giu
        ),
    ];
    const match = matches.at(0);
    if (!match || matches.length !== 1) {
        return null;
    }
    const startBeat = Number(match[1]);
    const endBeat = Number(match[2]);
    if (!Number.isFinite(startBeat) || !Number.isFinite(endBeat) || startBeat < 0 || endBeat <= startBeat) {
        return null;
    }
    return {
        startBeat,
        endBeat,
        startIndex: match.index,
        endIndex: match.index + match[0].length,
    };
}

/** A stated section name: a quoted name whole, or the text with trailing punctuation dropped; null for a choice. */
export function parseExplicitSectionName(value: string): string | null {
    const trimmed = value.trim();
    const quoted = /^(?:"([^"]+)"|'([^']+)'|“([^”]+)”|‘([^’]+)’)$/u.exec(trimmed);
    const quotedName = quoted?.[1] ?? quoted?.[2] ?? quoted?.[3] ?? quoted?.[4];
    if (quotedName !== undefined) {
        return quotedName.trim() || null;
    }
    if (!trimmed || /\b(?:either|or)\b/iu.test(trimmed)) {
        return null;
    }
    return trimmed.replace(/[,:;.?!]+$/u, '').trim() || null;
}

function readSectionRequestSlots(promptText: string): SectionNameSlots | null {
    const range = getSectionRangeFromPrompt(promptText);
    return range ? readSectionNameSlots(promptText, range) : null;
}

export function getSectionNameSlot(promptText: string): string | null {
    return readSectionRequestSlots(promptText)?.nameSlot ?? null;
}

/** The text after a leading "named" or "called" label in a section name slot, or null without one. */
export function getLabeledSectionName(slot: string): string | null {
    return /^(?:named|called)\s+(.+)$/iu.exec(slot)?.[1] ?? null;
}

export function getSectionNewNameFromPrompt(promptText: string): string | null {
    if (!/\brename(?:\s+the)?\s+section\b/iu.test(promptText)) {
        return null;
    }
    const rawName = readSectionRequestSlots(promptText)?.newNameText;
    if (rawName === null || rawName === undefined) {
        return null;
    }
    const rationale = /\s+(?=(?:because|since|so|for|which|when|where)\b)/iu.exec(rawName);
    return parseExplicitSectionName(rawName.slice(0, rationale?.index ?? rawName.length));
}
