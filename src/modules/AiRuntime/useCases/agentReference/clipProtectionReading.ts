import { type ProjectContext } from '../../models/ProjectContext';
import { scanPromptQuotedText } from '../../transformers/promptParser/promptQuotedText';
import { getSelectedClipReferenceIds } from '../../transformers/promptParser/selectedClipReference';

import { blankRanges } from './blankRanges';
import { normalizePromptText } from './groundingStrategies/normalizePromptText';
import { CONNECTIVE_WORDS, CONVENTIONAL_WORDS, protectionObjectForms } from './protectionObjectForms';
import { PROTECTION_VERB, protectionSlots, type Range, type Slot } from './readProtectionSlots';
import { refinementRequestReading } from './refinementRequestReading';
import { resolveAgentReference } from './resolveAgentReference';

export type ExplicitlyProtectedClip = { id: string; name: string };
export type ExplicitClipProtection = {
    clips: ExplicitlyProtectedClip[];
    complete: boolean;
};
type ProjectClip = ProjectContext['tracks'][number]['clips'][number];

const protectionClauseBoundary = String.raw`(?:;|[.!?](?=\s|$))`;
const protectionReferenceCharacter = String.raw`(?:(?!${protectionClauseBoundary})[\s\S])`;
const protectionPattern = new RegExp(
    String.raw`\b${PROTECTION_VERB}\s+(${protectionReferenceCharacter}+?)\s+unchanged\b`,
    'giu'
);
const nextInstructionVerb = String.raw`(?:${PROTECTION_VERB}|set|change|adjust|add|create|make|mute|remove|delete|rename|insert|move|copy|duplicate|trim|split|glue|stretch|quantize|transpose|normalize|fade|route|solo|arm)`;
const nextInstruction = String.raw`(?:(?:and|then)\s+)*${nextInstructionVerb}\b`;
const exclusionPattern = new RegExp(
    String.raw`\b(?:excluding|except)\s+(${protectionReferenceCharacter}+?)(?=${protectionClauseBoundary}|,\s*(?=${nextInstruction})|\s+(?=(?:and|then)\s+${nextInstruction})|$)`,
    'giu'
);
const emptyProtectionPattern = new RegExp(String.raw`\b${PROTECTION_VERB}\s+unchanged\b`, 'iu');
const protectionVerbPattern = new RegExp(String.raw`\b${PROTECTION_VERB}\b`, 'iu');
const protectionClauseStartPattern = new RegExp(String.raw`^${PROTECTION_VERB}\b`, 'iu');
const allProtectionVerbsPattern = new RegExp(String.raw`\b${PROTECTION_VERB}\b`, 'giu');
const exclusionVerbPattern = /\b(?:excluding|except)\b/giu;
const protectionClauseBoundaryPattern = new RegExp(protectionClauseBoundary, 'giu');
// The courtesy words a request opens with ahead of its verb, any number in any order, joined by any run of
// whitespace and punctuation, and nothing else.
const courtesyWords = String.raw`(?:please|can\s+you|could\s+you|would\s+you|just|now|ok|okay|actually|also|hi|hey|hello|thanks|thank\s+you|kindly|sorry)`;
const courtesySeparators = String.raw`[\s,.!…–—-]*`;
const courtesyOpeningPattern = new RegExp(
    String.raw`^${courtesySeparators}(?:${courtesyWords}(?![\p{L}\p{N}'])${courtesySeparators})*$`,
    'iu'
);
const referenceSeparatorPattern = /,\s*(?:and\b\s*)?|\s+and\s+/giu;
const clipNounPattern = /\bclips?\b/iu;

function projectClips(context: ProjectContext): ProjectClip[] {
    return context.tracks.flatMap((track) => track.clips);
}

/** A list member's text and where it stands in the request. */
export type ReferenceMember = Range & { text: string };
type ProtectedReferenceParse = {
    complete: boolean;
    references: { whole: string; members: ReferenceMember[] }[];
};
type ReferenceListParse = { complete: boolean; references: ReferenceMember[] };

function hasDanglingProtectionClause(maskedPrompt: string, completeVerbStarts: ReadonlySet<number>): boolean {
    const boundaries = [...maskedPrompt.matchAll(protectionClauseBoundaryPattern)];
    for (const verb of maskedPrompt.matchAll(allProtectionVerbsPattern)) {
        if (completeVerbStarts.has(verb.index)) {
            continue;
        }
        const precedingBoundary = boundaries.findLast((boundary) => boundary.index + boundary[0].length <= verb.index);
        const clauseStart = precedingBoundary ? precedingBoundary.index + precedingBoundary[0].length : 0;
        const prefix = maskedPrompt.slice(clauseStart, verb.index).trim();
        if (courtesyOpeningPattern.test(prefix) || /\b(?:and|then)\s*$/iu.test(prefix)) {
            return true;
        }
    }
    return false;
}

function readReferenceMember(reference: string, offset: number, start: number, end: number): ReferenceMember {
    const raw = reference.slice(start, end);
    const text = raw.trim();
    const memberStart = offset + start + (raw.length - raw.trimStart().length);
    return { text, start: memberStart, end: memberStart + text.length };
}

/** Split a protected reference at its list separators; `offset` is where the reference stands in the request. */
function splitProtectedReferenceList(reference: string, offset: number): ReferenceListParse {
    const quoteScan = scanPromptQuotedText(reference);
    const maskedReference = quoteScan.maskedText.trim();
    if (!quoteScan.complete || /^and\b|\band$/iu.test(maskedReference)) {
        return { complete: false, references: [] };
    }

    const references: ReferenceMember[] = [];
    let start = 0;
    for (const separator of quoteScan.maskedText.matchAll(referenceSeparatorPattern)) {
        if (separator.index === undefined) {
            continue;
        }
        const item = readReferenceMember(reference, offset, start, separator.index);
        if (item.text.length === 0 || /^and\b|\band$/iu.test(scanPromptQuotedText(item.text).maskedText.trim())) {
            return { complete: false, references: [] };
        }
        references.push(item);
        start = separator.index + separator[0].length;
    }
    const finalItem = readReferenceMember(reference, offset, start, reference.length);
    if (finalItem.text.length === 0 || /^and\b|\band$/iu.test(scanPromptQuotedText(finalItem.text).maskedText.trim())) {
        return { complete: false, references: [] };
    }
    references.push(finalItem);
    return { complete: true, references };
}

/** A clause protects when a protection verb or a prohibition opens it, never a bare closer or a carve-out. */
function opensProtectionClause(slot: Slot, maskedPrompt: string, range: Range): boolean {
    return slot.lead === 'prohibition' || protectionClauseStartPattern.test(maskedPrompt.slice(range.start));
}

const trailingClauseSeparatorPattern = /\s*[,;]\s*(?:(?:and|but|then)\s*)?$/iu;

/**
 * A prohibition, like a self-closing verb slot, has no closing word, so its slot runs to the next clause: drop the
 * separator that joins them.
 */
function readSlotReference(prompt: string, slot: Slot): string {
    const reference = prompt.slice(slot.start, slot.end);
    const hasNoCloser = slot.lead === 'prohibition' || (slot.lead === 'verb' && slot.strict && slot.closer === null);
    return hasNoCloser ? reference.replace(trailingClauseSeparatorPattern, '') : reference;
}

type NameBlanking = { text: string; names: Range[]; ambiguous: boolean };

/**
 * Blank every project object's name so a verb inside a name never reads as the next instruction. A name wholly
 * inside a protection's opening words stays readable. A name that otherwise overlaps them, by containing them
 * or by straddling them, cannot be told from the opener, so the reading is ambiguous.
 */
function blankObjectNames(maskedText: string, prompt: string, context: ProjectContext): NameBlanking {
    const references = refinementRequestReading.references(prompt, refinementRequestReading.candidates(context));
    const starts = protectionSlots.startRanges(maskedText, references);
    const insideStart = (reference: Range) =>
        starts.some((start) => reference.start >= start.start && reference.end <= start.end);
    const overlapsStart = (reference: Range) =>
        starts.some((start) => reference.start < start.end && reference.end > start.start);
    return {
        text: blankRanges(
            maskedText,
            references.filter((reference) => !overlapsStart(reference))
        ),
        names: references,
        ambiguous: references.some((reference) => overlapsStart(reference) && !insideStart(reference)),
    };
}

function getProtectedReferenceTexts(prompt: string, context: ProjectContext): ProtectedReferenceParse {
    const quoteScan = scanPromptQuotedText(prompt);
    const clips = projectClips(context);
    const references: ProtectedReferenceParse['references'] = [];
    let complete = !emptyProtectionPattern.test(quoteScan.maskedText);
    const completeVerbStarts = new Set<number>();
    const completeExclusionStarts = new Set<number>();
    const addReference = (reference: string, offset: number) => {
        const parsed = splitProtectedReferenceList(reference, offset);
        complete &&= parsed.complete;
        const whole = reference.trim();
        if (whole.length > 0) {
            references.push({ whole, members: parsed.references });
        }
    };

    for (const match of [
        ...quoteScan.maskedText.matchAll(protectionPattern),
        ...quoteScan.maskedText.matchAll(exclusionPattern),
    ]) {
        if (match.index === undefined || match[1] === undefined) {
            continue;
        }
        if (protectionClauseStartPattern.test(match[0])) {
            completeVerbStarts.add(match.index);
        } else {
            completeExclusionStarts.add(match.index);
        }
        const referenceOffset = match[0].indexOf(match[1]);
        const referenceStart = match.index + referenceOffset;
        addReference(prompt.slice(referenceStart, referenceStart + match[1].length), referenceStart);
    }

    const blanking = blankObjectNames(quoteScan.maskedText, prompt, context);
    complete &&= !blanking.ambiguous;
    for (const slot of protectionSlots.read(blanking.text, blanking.names)) {
        const range = slot.completeRange;
        if (
            range === null ||
            !slot.strict ||
            completeVerbStarts.has(range.start) ||
            !opensProtectionClause(slot, quoteScan.maskedText, range)
        ) {
            continue;
        }
        const reference = readSlotReference(prompt, slot);
        if (
            !isAggregateControlReference(reference) &&
            resolveProtectedClipIds(reference, clips, context).length === 0
        ) {
            continue;
        }
        completeVerbStarts.add(range.start);
        addReference(reference, slot.start);
    }

    complete &&= !hasDanglingProtectionClause(quoteScan.maskedText, completeVerbStarts);
    complete &&= [...quoteScan.maskedText.matchAll(exclusionVerbPattern)].every((match) =>
        completeExclusionStarts.has(match.index)
    );
    if (!quoteScan.complete && protectionVerbPattern.test(quoteScan.maskedText)) {
        complete = false;
    }
    return { complete, references };
}

function getReservedSelectedClipIds(
    reference: string,
    clips: readonly ProjectClip[],
    context: ProjectContext
): string[] | null {
    if (!/^(?:the\s+)?selected\s+clips?$/iu.test(reference.trim())) {
        return null;
    }
    const selectedIds = new Set(getSelectedClipReferenceIds(context));
    return clips.filter((clip) => selectedIds.has(clip.id)).map((clip) => clip.id);
}

function resolveProtectedClipIds(reference: string, clips: readonly ProjectClip[], context: ProjectContext): string[] {
    const selectedClipIds = getReservedSelectedClipIds(reference, clips, context);
    if (selectedClipIds !== null) {
        return selectedClipIds;
    }

    const normalizedReference = normalizePromptText(reference);
    const literalClipIds = clips
        .filter((clip) => normalizePromptText(clip.name) === normalizedReference || clip.id === reference.trim())
        .map((clip) => clip.id);
    if (literalClipIds.length > 0) {
        return literalClipIds;
    }

    const clipIds = new Set(clips.map((clip) => clip.id));
    const resolvedIds = new Set<string>();
    for (const clip of clips) {
        const result = resolveAgentReference({
            prompt: reference,
            assertedId: clip.id,
            capability: 'clip',
            context,
        });
        if (result.status === 'resolved') {
            resolvedIds.add(result.id);
            continue;
        }
        // Execution needs qualification for a track/clip name collision; an aggregate protection keeps both.
        if (result.reason === 'ungrounded-target' && isAggregateControlReference(reference)) {
            for (const candidate of result.candidates) {
                if (clipIds.has(candidate.id) && candidate.evidence.includes('exact-name')) {
                    resolvedIds.add(candidate.id);
                }
            }
        }
        const candidateIds = result.reason === 'ambiguous-target' ? (result.candidateIds ?? []) : [];
        for (const candidateId of candidateIds) {
            if (clipIds.has(candidateId)) {
                resolvedIds.add(candidateId);
            }
        }
    }
    return [...resolvedIds];
}

function isTrackOnlyReference(reference: string, context: ProjectContext): boolean {
    const maskedReference = scanPromptQuotedText(reference).maskedText;
    if (/\btracks?\b/iu.test(maskedReference) && !clipNounPattern.test(maskedReference)) {
        return true;
    }
    const normalizedReference = normalizePromptText(reference);
    return context.tracks.some(
        (track) => normalizedReference === normalizePromptText(track.name) || reference.trim() === track.id
    );
}

function isAggregateControlReference(reference: string): boolean {
    const masked = scanPromptQuotedText(reference).maskedText;
    const tokens = protectionObjectForms
        .readTokens(reference, masked, { start: 0, end: reference.length })
        .filter((token) => token.quoted || !CONNECTIVE_WORDS.has(token.lower));
    const owner = tokens.slice(0, -1);
    const control = tokens.at(-1);
    return (
        control !== undefined &&
        !tokens.some((token) => token.quoted) &&
        protectionObjectForms.isControl(control.lower) &&
        owner.length > 0 &&
        owner.every((token) => CONVENTIONAL_WORDS.has(token.lower))
    );
}

function readClipProtection(
    prompt: string,
    context: ProjectContext
): ExplicitClipProtection & { unresolvedMembers: ReferenceMember[] } {
    const clips = projectClips(context);
    const parsedReferences = getProtectedReferenceTexts(prompt, context);
    const protectedIds = new Set<string>();
    const unresolvedMembers: ReferenceMember[] = [];

    let complete = parsedReferences.complete;
    for (const { whole, members } of parsedReferences.references) {
        const wholeIds = resolveProtectedClipIds(whole, clips, context);
        for (const clipId of wholeIds) {
            protectedIds.add(clipId);
        }
        const wholeIsLiteralName =
            wholeIds.length === 1 &&
            clips.some(
                (clip) =>
                    clip.id === wholeIds[0] &&
                    (normalizePromptText(whole) === normalizePromptText(clip.name) || whole === clip.id)
            );
        const wholeIsQuoted =
            scanPromptQuotedText(whole)
                .maskedText.replaceAll(/["'“”‘’]/gu, '')
                .trim().length === 0;
        if (wholeIsLiteralName && wholeIsQuoted) {
            continue;
        }
        for (const member of members) {
            const ids = resolveProtectedClipIds(member.text, clips, context);
            const resolved =
                ids.length > 0 ||
                isTrackOnlyReference(member.text, context) ||
                isAggregateControlReference(member.text);
            complete &&= resolved;
            if (!resolved) {
                unresolvedMembers.push(member);
            }
            for (const clipId of ids) {
                protectedIds.add(clipId);
            }
        }
    }

    return {
        clips: clips.filter((clip) => protectedIds.has(clip.id)).map(({ id, name }) => ({ id, name })),
        complete,
        unresolvedMembers,
    };
}

/**
 * Whether a text speaks of a clip: it names the clip kind outside its quotations ("the Missing clip
 * punchy"), or the clip reader resolves it to a project clip, by its name in any case ("the lead
 * part" for a clip named Lead Part).
 */
function namesClip(text: string, context: ProjectContext): boolean {
    return (
        clipNounPattern.test(scanPromptQuotedText(text).maskedText) ||
        resolveProtectedClipIds(text, projectClips(context), context).length > 0
    );
}

/**
 * One reading of a request's explicit clip protections and exclusions, shared by the callers that
 * read its protected clips and completeness and the one that reads which members did not resolve.
 */
export const clipProtectionReading = { read: readClipProtection, namesClip } as const;
