import { blankQuotedLabels } from './blankQuotedLabels';
import { normalizePromptText } from './groundingStrategies/normalizePromptText';

const SECTION_INTENT_PATTERN = /\b(add|create|remove|delete|rename)(?:\s+the|\s+a)?\s+section\b/giu;
const RENAME_CONNECTOR_PATTERN = /\s+(?:to|as)\s+/giu;
const QUOTED_OLD_NAME_RENAME =
    /^((?:(?:named|called)\s+)?(?:"[^"]+"|'[^']+'|“[^”]+”|‘[^’]+’))\s+(?:to|as)\s+(.+?)\s*$/iu;
const NAME_LABEL = /^(?:named|called)\s+/iu;

export type SectionNameSlots = {
    /** The text that names the section: before the range, after it behind a label, or after a range-first intent. */
    nameSlot: string;
    /** The text after "to" or "as" that names a rename's new name, or null without one. */
    newNameText: string | null;
};

/** What a section request is read for: the command being grounded and the sections the project holds. */
export type SectionCommandReading = {
    /**
     * The intent phrase that named the command ("remove the section"). Only a section intent of the same
     * kind names its slot; a phrase naming no section command lets every section intent name it.
     */
    intentPhrase: string;
    /** The name of every existing section, one of which an unquoted rename splitting several ways must state whole. */
    sectionNames: readonly string[];
};

/** The section command each intent verb names, so "delete" reads as "remove" and "create" as "add". */
const SECTION_COMMAND_KINDS: ReadonlyMap<string, string> = new Map([
    ['add', 'add'],
    ['create', 'add'],
    ['remove', 'remove'],
    ['delete', 'remove'],
    ['rename', 'rename'],
]);

function readSectionCommandKind(verb: string | undefined): string | undefined {
    return verb === undefined ? undefined : SECTION_COMMAND_KINDS.get(verb.toLowerCase());
}

function readNewNameText(text: string): string | null {
    return /^\s+(?:to|as)\s+(.+?)\s*$/iu.exec(text)?.[1] ?? null;
}

function namesOneExistingSection(nameSlot: string, sectionNames: readonly string[]): boolean {
    const name = normalizePromptText(nameSlot.replace(NAME_LABEL, ''));
    return name.length > 0 && sectionNames.some((sectionName) => normalizePromptText(sectionName) === name);
}

/**
 * A rename's "<old name> to <new name>" text, split at a "to" or "as" outside quotes. A quoted old name
 * splits right after its quote. An unquoted text that could split more than one way splits only where
 * the old name is one whole existing section, and reads as no request when that settles nothing.
 */
function splitRenameText(text: string, sectionNames: readonly string[]): SectionNameSlots | null {
    const quoted = QUOTED_OLD_NAME_RENAME.exec(text);
    if (quoted) {
        return { nameSlot: quoted[1] ?? text, newNameText: quoted[2] ?? null };
    }
    const splits = Array.from(blankQuotedLabels(text).matchAll(RENAME_CONNECTOR_PATTERN), (connector) => ({
        nameSlot: text.slice(0, connector.index),
        newNameText: text.slice(connector.index + connector[0].length).trim(),
    }));
    if (splits.length <= 1) {
        return splits[0] ?? { nameSlot: text, newNameText: null };
    }
    const wholeOldNames = splits.filter((split) => namesOneExistingSection(split.nameSlot, sectionNames));
    return wholeOldNames.length === 1 ? (wholeOldNames[0] ?? null) : null;
}

/**
 * The name and new-name text of the section request, read from the grounded command's own section intent
 * nearest its beat range, outside quoted names: the last one before the range, else the first one after
 * it. A request that names its section right after the intent keeps the name before the range; one that
 * gives the intent no name reads a "named" or "called" label after the range.
 */
export function readSectionNameSlots(
    promptText: string,
    range: { startIndex: number; endIndex: number },
    reading: SectionCommandReading
): SectionNameSlots | null {
    const commandKind = readSectionCommandKind(normalizePromptText(reading.intentPhrase).split(' ')[0]);
    const intents = Array.from(blankQuotedLabels(promptText).matchAll(SECTION_INTENT_PATTERN)).filter(
        (match) => commandKind === undefined || readSectionCommandKind(match[1]) === commandKind
    );
    const before = intents.findLast((match) => match.index + match[0].length <= range.startIndex);
    const after = intents.find((match) => match.index >= range.endIndex);
    const intent = before ?? after;
    if (!intent) {
        return null;
    }
    const intentEnd = intent.index + intent[0].length;
    const renames = readSectionCommandKind(intent[1]) === 'rename';
    if (!before) {
        const rest = promptText.slice(intentEnd).trim();
        return renames ? splitRenameText(rest, reading.sectionNames) : { nameSlot: rest, newNameText: null };
    }
    const nameSlot = promptText.slice(intentEnd, range.startIndex).trim();
    const suffix = promptText.slice(range.endIndex);
    const label = nameSlot.length === 0 ? /^\s+((?:named|called)\s+.+?)\s*$/iu.exec(suffix)?.[1] : undefined;
    if (label !== undefined) {
        return renames ? splitRenameText(label, reading.sectionNames) : { nameSlot: label, newNameText: null };
    }
    return { nameSlot, newNameText: readNewNameText(suffix) };
}
