import { getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../models/ProjectContext';
import { scanPromptQuotedText } from '../../transformers/promptParser/promptQuotedText';
import { getSelectedClipReferenceIds } from '../../transformers/promptParser/selectedClipReference';

import { blankRanges } from './blankRanges';
import {
    EXTENDED_CLOSER_TAIL,
    EXTENDED_HELD_CLOSER,
    EXTENDED_STATE_CLOSER,
    INNER_CLAUSE_BREAK_PATTERN,
} from './closedProtectionClosers';
import { isExplicitCommandClause } from './groundingStrategies/isExplicitCommandClause';
import { normalizePromptText } from './groundingStrategies/normalizePromptText';
import { CONNECTIVE_WORDS, CONVENTIONAL_WORDS, protectionObjectForms } from './protectionObjectForms';
import {
    ALL_PROTECTION_VERB,
    courtesyWords,
    EXTENDED_PROTECTION_VERB,
    PLAIN_PROTECTION_VERB,
    PROTECTION_CLAUSE_OPENING,
} from './protectionVerbs';
import {
    FILLER_WORDS,
    INTENSIFIER_WORDS,
    PROTECTION_VERB,
    protectionSlots,
    type Range,
    type Slot,
} from './readProtectionSlots';
import { refinementRequestReading } from './refinementRequestReading';
import { resolveAgentReference } from './resolveAgentReference';

export { courtesyWords };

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
const extendedClosedProtectionPattern = new RegExp(
    String.raw`${PROTECTION_CLAUSE_OPENING}(${EXTENDED_PROTECTION_VERB})\s+(${protectionReferenceCharacter}+?)(?:\s+${INTENSIFIER_WORDS})?\s+(?:(?:${EXTENDED_STATE_CLOSER})\b|(?:${EXTENDED_HELD_CLOSER})\b${EXTENDED_CLOSER_TAIL})`,
    'giu'
);
const plainTrailingFillerPattern = new RegExp(String.raw`(?:[\s,]+(?:${FILLER_WORDS})\b)*[\s,]*$`, 'iu');
const nextInstructionVerb = String.raw`(?:${ALL_PROTECTION_VERB}|set|change|adjust|add|create|make|mute|remove|delete|rename|insert|move|copy|duplicate|trim|split|glue|stretch|quantize|transpose|normalize|fade|route|solo|arm)`;
const nextInstruction = String.raw`(?:(?:and|then)\s+)*${nextInstructionVerb}\b`;
const exclusionPattern = new RegExp(
    String.raw`\b(?:excluding|except)\s+(${protectionReferenceCharacter}+?)(?=${protectionClauseBoundary}|,\s*(?=${nextInstruction})|\s+(?=(?:and|then)\s+${nextInstruction})|$)`,
    'giu'
);
const emptyProtectionPattern = new RegExp(
    String.raw`${PROTECTION_CLAUSE_OPENING}${ALL_PROTECTION_VERB}\s+(?:(?:${EXTENDED_STATE_CLOSER})\b|(?:${EXTENDED_HELD_CLOSER})\b${EXTENDED_CLOSER_TAIL})`,
    'iu'
);
const protectionVerbPattern = new RegExp(String.raw`\b${PROTECTION_VERB}\b`, 'iu');
const extendedProtectionClauseStartPattern = new RegExp(
    String.raw`${PROTECTION_CLAUSE_OPENING}${EXTENDED_PROTECTION_VERB}\b`,
    'iu'
);
const protectionClauseStartPattern = new RegExp(String.raw`^${PROTECTION_VERB}\b`, 'iu');
const coreProtectionVerbsPattern = new RegExp(String.raw`\b${PROTECTION_VERB}\b`, 'giu');
const exclusionVerbPattern = /\b(?:excluding|except)\b/giu;
const protectionClauseBoundaryPattern = new RegExp(protectionClauseBoundary, 'giu');
const plainProtectionPattern = new RegExp(String.raw`${PROTECTION_CLAUSE_OPENING}${PLAIN_PROTECTION_VERB}\s+`, 'giu');
const plainProtectionStartPattern = new RegExp(
    String.raw`^(?:${ALL_PROTECTION_VERB}|do\s+not|don['’]?t|never)\b`,
    'iu'
);
const plainWhileClausePattern = /(?:,\s*)?\b(?:while|whilst)\b/iu;
const plainInstructionJoinerPattern = new RegExp(
    String.raw`(?:\s*,\s*|\s+(?=(?:and|but|then)\b))(?:(?:and|but|then|${courtesyWords})\b[\s,]*)*`,
    'giu'
);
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
    for (const verb of maskedPrompt.matchAll(coreProtectionVerbsPattern)) {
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

/** A prohibition has no closing word, so its slot runs to the next clause: drop the separator that joins them. */
function readSlotReference(prompt: string, slot: Slot): string {
    const reference = prompt.slice(slot.start, slot.end);
    return slot.lead === 'prohibition' ? reference.replace(trailingClauseSeparatorPattern, '') : reference;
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

function opensPlainNextInstruction(text: string): boolean {
    const trimmed = text.trimStart();
    if (trimmed.length === 0) {
        return false;
    }
    return (
        plainProtectionStartPattern.test(trimmed) ||
        protectionSlots.statesAction(trimmed) ||
        isExplicitCommandClause(trimmed, getExecutableAppActionGroundingCatalog())
    );
}

function findPlainClipProtectionEnd(maskedText: string, start: number): number {
    const boundaryMatch = new RegExp(protectionClauseBoundary, 'giu');
    boundaryMatch.lastIndex = start;
    const hardEnd = boundaryMatch.exec(maskedText)?.index ?? maskedText.length;
    const slice = maskedText.slice(start, hardEnd);
    let end = hardEnd;
    const whileMatch = plainWhileClausePattern.exec(slice);
    if (whileMatch?.index !== undefined) {
        end = Math.min(end, start + whileMatch.index);
    }
    for (const joiner of slice.matchAll(plainInstructionJoinerPattern)) {
        const afterJoiner = slice.slice(joiner.index + joiner[0].length);
        if (opensPlainNextInstruction(afterJoiner)) {
            end = Math.min(end, start + joiner.index);
            break;
        }
    }
    const trimmed = maskedText.slice(start, end).replace(plainTrailingFillerPattern, '');
    return start + trimmed.length;
}

function memberNamesClip(memberText: string, clips: readonly ProjectClip[], context: ProjectContext): boolean {
    return (
        clipNounPattern.test(scanPromptQuotedText(memberText).maskedText) ||
        resolveProtectedClipIds(memberText, clips, context).length > 0
    );
}

function collectExtendedClosedReferences(input: {
    maskedText: string;
    prompt: string;
    completeVerbStarts: Set<number>;
    addReference: (reference: string, offset: number) => void;
}): void {
    const { maskedText, prompt, completeVerbStarts, addReference } = input;
    for (const match of maskedText.matchAll(extendedClosedProtectionPattern)) {
        if (match.index === undefined || match[1] === undefined || match[2] === undefined) {
            continue;
        }
        const referenceStart = match.index + match[0].indexOf(match[2], match[1].length);
        const referenceEnd = referenceStart + match[2].length;
        const inner = maskedText.slice(referenceStart, referenceEnd);
        if (
            findPlainClipProtectionEnd(maskedText, referenceStart) < referenceEnd ||
            INNER_CLAUSE_BREAK_PATTERN.test(inner)
        ) {
            continue;
        }
        completeVerbStarts.add(match.index);
        addReference(prompt.slice(referenceStart, referenceEnd), referenceStart);
    }
}

function collectPlainClipReferences(input: {
    maskedText: string;
    prompt: string;
    clips: readonly ProjectClip[];
    context: ProjectContext;
    completeVerbStarts: Set<number>;
    references: ProtectedReferenceParse['references'];
}): boolean {
    const { maskedText, prompt, clips, context, completeVerbStarts, references } = input;
    let complete = true;
    for (const verb of maskedText.matchAll(plainProtectionPattern)) {
        if (verb.index === undefined || completeVerbStarts.has(verb.index)) {
            continue;
        }
        const referenceStart = verb.index + verb[0].length;
        const referenceEnd = findPlainClipProtectionEnd(maskedText, referenceStart);
        const rawReference = prompt.slice(referenceStart, referenceEnd);
        if (rawReference.trim().length === 0) {
            continue;
        }
        completeVerbStarts.add(verb.index);
        const parsed = splitProtectedReferenceList(rawReference, referenceStart);
        const namesAnyClip =
            parsed.references.some((member) => memberNamesClip(member.text, clips, context)) ||
            (!parsed.complete && memberNamesClip(rawReference, clips, context));
        if (!namesAnyClip) {
            continue;
        }
        complete &&= parsed.complete;
        const whole = rawReference.trim();
        if (whole.length > 0) {
            references.push({ whole, members: parsed.references });
        }
    }
    return complete;
}

function collectSlotReferences(input: {
    blanking: NameBlanking;
    maskedText: string;
    prompt: string;
    clips: readonly ProjectClip[];
    context: ProjectContext;
    completeVerbStarts: Set<number>;
    addReference: (reference: string, offset: number) => void;
}): void {
    const { blanking, maskedText, prompt, clips, context, completeVerbStarts, addReference } = input;
    for (const slot of protectionSlots.read(blanking.text, blanking.names)) {
        const range = slot.completeRange;
        if (
            range === null ||
            !slot.strict ||
            completeVerbStarts.has(range.start) ||
            !opensProtectionClause(slot, maskedText, range)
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
        const verbEnd = /^\S+/u.exec(match[0])?.[0].length ?? 0;
        const referenceStart = match.index + match[0].indexOf(match[1], verbEnd);
        addReference(prompt.slice(referenceStart, referenceStart + match[1].length), referenceStart);
    }

    collectExtendedClosedReferences({
        maskedText: quoteScan.maskedText,
        prompt,
        completeVerbStarts,
        addReference,
    });

    const blanking = blankObjectNames(quoteScan.maskedText, prompt, context);
    complete &&= !blanking.ambiguous;
    collectSlotReferences({
        blanking,
        maskedText: quoteScan.maskedText,
        prompt,
        clips,
        context,
        completeVerbStarts,
        addReference,
    });

    complete &&= collectPlainClipReferences({
        maskedText: quoteScan.maskedText,
        prompt,
        clips,
        context,
        completeVerbStarts,
        references,
    });

    complete &&= !hasDanglingProtectionClause(quoteScan.maskedText, completeVerbStarts);
    complete &&= [...quoteScan.maskedText.matchAll(exclusionVerbPattern)].every((match) =>
        completeExclusionStarts.has(match.index)
    );
    if (
        !quoteScan.complete &&
        (protectionVerbPattern.test(quoteScan.maskedText) ||
            extendedProtectionClauseStartPattern.test(quoteScan.maskedText))
    ) {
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

const LEADING_TRACK_DETERMINER = /^(?:the|my|our|your)\s+/iu;

function matchesTrackNameOrId(candidate: string, context: ProjectContext): boolean {
    const trimmed = candidate.trim();
    const normalizedFull = normalizePromptText(trimmed);
    const normalizedWithoutDeterminer = normalizePromptText(trimmed.replace(LEADING_TRACK_DETERMINER, ''));
    return (
        normalizedFull.length > 0 &&
        context.tracks.some((track) => {
            const trackName = normalizePromptText(track.name);
            return normalizedFull === trackName || normalizedWithoutDeterminer === trackName || trimmed === track.id;
        })
    );
}

const LEADING_CONTROL_PREPOSITION = /^(?:of|on)\s+/iu;
const LEADING_ARTICLE_TOKEN = /^(?:the|my|our|your)$/iu;

function isTrackControlReference(reference: string, maskedReference: string, context: ProjectContext): boolean {
    const sanitized = reference.replaceAll(/['’]s\b/giu, (match, offset: number) =>
        maskedReference[offset] === reference[offset] ? '  ' : match
    );
    const tokens = protectionObjectForms.readTokens(sanitized, maskedReference, { start: 0, end: sanitized.length });
    if (tokens.length < 2) {
        return false;
    }
    const last = tokens.at(-1);
    if (last !== undefined && protectionObjectForms.isControl(last.lower)) {
        const owner = tokens
            .slice(0, -1)
            .map((token) => token.text)
            .join(' ');
        if (matchesTrackNameOrId(owner, context)) {
            return true;
        }
    }
    const firstIndex = tokens.findIndex((token) => token.quoted || !LEADING_ARTICLE_TOKEN.test(token.lower));
    const first = firstIndex >= 0 ? tokens[firstIndex] : undefined;
    if (first !== undefined && protectionObjectForms.isControl(first.lower)) {
        const owner = tokens
            .slice(firstIndex + 1)
            .map((token) => token.text)
            .join(' ')
            .replace(LEADING_CONTROL_PREPOSITION, '');
        return matchesTrackNameOrId(owner, context);
    }
    return false;
}

function isTrackOnlyReference(reference: string, context: ProjectContext): boolean {
    const maskedReference = scanPromptQuotedText(reference).maskedText;
    if (/\btracks?\b/iu.test(maskedReference) && !clipNounPattern.test(maskedReference)) {
        return true;
    }
    if (matchesTrackNameOrId(reference, context)) {
        return true;
    }
    return !clipNounPattern.test(maskedReference) && isTrackControlReference(reference, maskedReference, context);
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
