import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';
import { projectClipMidiEvents } from '#/modules/MIDI/useCases';
import { CLIP_LOOP_WINDOW_BEAT_TOLERANCE, resolveClipLoopPassGrid } from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';
import { isRecord } from '#/utils/structuralEquality';

import { type ProjectContext, type ProjectContextClip } from '../../../models/ProjectContext';
import { blankRanges } from '../blankRanges';

import { escapeRegExp } from './escapeRegExp';
import { findFirstOwnedClause } from './findFirstOwnedClause';
import { findLastOwnedClause } from './findLastOwnedClause';
import { findQuotedLabelSpans } from './findQuotedLabelSpans';
import { findRangePhrases, type RangeBeats } from './findRangePhrases';
import { getPromptClauses } from './getPromptClauses';
import { isBlankedQuotedLabel } from './isBlankedQuotedLabel';
import { isCommandlessObjectClause } from './isCommandlessObjectClause';
import { isTimePositionFigure } from './isTimePositionFigure';
import { maskObjectNames } from './maskObjectNames';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { readClauseOwners } from './readClauseOwners';
import { readCompatibilityForm } from './readCompatibilityForm';
import { readFigureTimePhrases } from './readFigureTimePhrases';
import { readPlaceTimePhrases } from './readPlaceTimePhrases';
import { readRequestTimePhrases } from './readRequestTimePhrases';
import { NOTE_VALUE_PATTERN, readWordedTimePhrases } from './readWordedTimePhrases';
import { type RequestTimePhrase } from './requestTimePhrase';
import { takesNameOrLabel } from './takesNameOrLabel';
import {
    ENDS_AFTER_NAME_INTRODUCER_AND_PUNCTUATION,
    POSITION_HEDGES,
    TIME_POSITION_PREPOSITIONS,
} from './timePositionPrepositions';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;

type GroundStatedNotesRangeInput = {
    catalog: GroundingCatalog;
    clipId: unknown;
    context: ProjectContext;
    notes: unknown;
    plannedActionNames: readonly string[];
    prompt: string;
    scopeStart: number;
};

type Span = { start: number; end: number };

type CandidateEvent = { id: string; startBeat: number; duration: number; velocity: number };

type OwnedClauseSelection = {
    firstIndex: number;
    lastIndex: number;
    ownIndex: number;
    start: number;
    end: number;
    clauses: ReturnType<typeof getPromptClauses>;
    owners: readonly (number | null)[];
    ownedSpans: readonly Span[];
    attachedIndices: ReadonlySet<number>;
};

const ALWAYS_PLACE_KINDS: ReadonlySet<RequestTimePhrase['kind']> = new Set([
    'bar-range',
    'bar-position',
    'beat-range',
    'beat-position',
    'section',
    'quoted-time',
]);

const COUNT_OR_CLOCK_KINDS: ReadonlySet<RequestTimePhrase['kind']> = new Set(['bar-count', 'beat-count', 'clock-time']);

const OPENER_PREPOSITIONS = [
    ...new Set([...TIME_POSITION_PREPOSITIONS.filter((word) => word !== 'for'), 'in', 'on', 'inside', 'throughout']),
].join('|');

const OPENER_HEDGES = `(?:${POSITION_HEDGES.join('|')})\\.?`;

const EXTENDED_OPENER_MODIFIERS =
    'first|last|final|next|previous|prior|second|third|fourth|opening|middle|closing|remaining|entire|whole';

const ARTICLE_POSITION_PREPOSITIONS = 'after|before|until|till|since|by|within';

/** Prepositions that introduce a timeline place rather than a bare duration ("for 2 beats") or loop noun ("in a 2-bar loop"). */
const PLACE_OPENER = new RegExp(
    String.raw`(?:^|\s)(?:(?:${OPENER_PREPOSITIONS})(?:\s+${OPENER_HEDGES})?(?:\s+the)?(?:\s+${OPENER_HEDGES})?(?:\s+(?:${EXTENDED_OPENER_MODIFIERS}))?|(?:${ARTICLE_POSITION_PREPOSITIONS})(?:\s+${OPENER_HEDGES})?\s+(?:a|an)(?:\s+${OPENER_HEDGES})?(?:\s+(?:${EXTENDED_OPENER_MODIFIERS}))?|for(?:\s+${OPENER_HEDGES})?\s+the(?:\s+${OPENER_HEDGES})?\s+(?:${EXTENDED_OPENER_MODIFIERS}))\s*[#~≈]?\s*$`,
    'iu'
);

const UNIVERSAL_EXCLUSIONS = '(?:everywhere|everything|anything|anywhere|all)';

const EXCLUSION_CUE_WORDS = `except|outside|not|never|no|none|nothing|nowhere|neither|without|excluding|omitting|leaving\\s+out|save\\s+for|barring|skip(?:ping)?|avoid(?:ing)?|omit|exclude|leave\\s+out|rather\\s+than|instead\\s+of|aside\\s+from|other\\s+than|apart\\s+from|zero\\s+notes|${UNIVERSAL_EXCLUSIONS}(?:\\s*,?\\s+but|\\s+(?:except|outside|other\\s+than|apart\\s+from|aside\\s+from))`;

const STANDALONE_PLACE_CLAUSE = new RegExp(
    String.raw`^(?:(?:only|just)\s+)?(?:${OPENER_PREPOSITIONS}|for\s+the|${EXCLUSION_CUE_WORDS})\b`,
    'iu'
);

const UNIVERSAL_BUT_PREFIX = new RegExp(String.raw`\b${UNIVERSAL_EXCLUSIONS}\s*,?\s+but\s*,?\s*$`, 'iu');

const NOTE_VALUE_WHOLE = new RegExp(`^(?:${NOTE_VALUE_PATTERN.source})$`, 'iu');

const EXTRA_NOTE_VALUE_WHOLE = /^(?:dotted\s+)?(?:64th|1\/(?:2|4|8|16|32|64))[-\s]+notes?(?:[-\s]+triplets?)?$/iu;

const SPELLED_OR_FRACTIONAL_DURATION =
    /^(?:(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)[-\s]+(?:bars?|beats?|measures?)|(?:half|quarter|third|eighth|sixteenth)\s+(?:of\s+)?(?:an?|the)\s+(?:bar|beat|measure))$/iu;

const NON_PLACE_BEFORE_BEAT = /\b(?:every|steady)\s+$/iu;

const NON_PLACE_BEFORE_SECOND = /\bwait\s+(?:a\s+)?$/iu;

const EXCLUSION_DIRECTLY_BEFORE_RANGE = new RegExp(
    String.raw`(?:(?:\b(?:${EXCLUSION_CUE_WORDS})|n['’]t)\s*,?\s+(?:(?:only|just|the|this|these|those|notes?|chords?|any|anything|a|single|them|it|put|putting|add|adding|place|placing|write|writing)\s+)*)$`,
    'iu'
);

const CLAUSE_ACTION_NEGATION =
    /(?:^|\b(?:and|but)\b)\s*(?:(?:please|just)\s+)*(?:do\s+not|don['’]t|never)\s+(?:add|put|place|write)\b/iu;

const LEADING_ARTICLE = /^(?:the|a|an)\s+/iu;

const LEADING_RANGE_MODIFIER = new RegExp(`^(?:${EXTENDED_OPENER_MODIFIERS})\\s+`, 'iu');

const LEADING_BLANKED_ARTICLE = /^\s*(?:the|a|an)\s+/iu;

function readUnmaskedObjectNames(context: ProjectContext): string[] {
    const deviceNames = context.tracks.flatMap((track) => track.devices.flatMap((device) => device.name ?? []));
    const laneNames = (context.automationLanes ?? []).map((lane) => lane.name);
    const layerNames = (context.adjustmentLayers ?? []).map((layer) => layer.name);
    return [...deviceNames, ...laneNames, ...layerNames]
        .map((name) => name.normalize('NFKC').trim())
        .filter((name) => name.length > 0)
        .toSorted((left, right) => right.length - left.length);
}

function findObjectNameSpans(text: string, names: readonly string[]): Span[] {
    const found: Span[] = [];
    for (const name of names) {
        const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(name)}(?![\\p{L}\\p{N}])`, 'giu');
        for (const match of text.matchAll(pattern)) {
            const span = { start: match.index, end: match.index + match[0].length };
            if (!found.some((existing) => span.start < existing.end && existing.start < span.end)) {
                found.push(span);
            }
        }
    }
    return found;
}

function coversWholeText(text: string, spans: readonly Span[]): boolean {
    return spans.length > 0 && !/[\p{L}\p{N}]/u.test(blankRanges(text, spans, ' '));
}

function isQuotedContentTimeOrPlace(contentText: string, maskedInner: string, placeNames: readonly string[]): boolean {
    const stripped = contentText.replace(LEADING_ARTICLE, '');
    const strippedForCount = stripped.replace(LEADING_RANGE_MODIFIER, '');
    if (
        coversWholeText(stripped, [...readFigureTimePhrases(stripped), ...readWordedTimePhrases(stripped)]) ||
        coversWholeText(strippedForCount, [
            ...readFigureTimePhrases(strippedForCount),
            ...readWordedTimePhrases(strippedForCount),
        ])
    ) {
        return true;
    }
    const anchored = `in ${contentText}`;
    const anchoredPhrases = readWordedTimePhrases(anchored);
    if (anchoredPhrases.length > 0 && !/[\p{L}\p{N}]/u.test(blankRanges(anchored, anchoredPhrases, ' ').slice(3))) {
        return true;
    }
    const places = readPlaceTimePhrases(maskedInner, contentText, placeNames);
    return (
        places.length > 0 &&
        !/[\p{L}\p{N}]/u.test(blankRanges(contentText, places, ' ').replace(LEADING_BLANKED_ARTICLE, ''))
    );
}

function findQuotedPlacesAfterNameIntroducers(
    prompt: string,
    context: ProjectContext,
    existingPhrases: readonly RequestTimePhrase[]
): RequestTimePhrase[] {
    const objectNamesMasked = maskObjectNames(prompt, context, []);
    const placeNamesMasked = maskObjectNames(prompt, { ...context, sections: [], markers: [] }, []);
    const placeNames = [...(context.sections ?? []), ...(context.markers ?? [])].map((place) =>
        place.name.normalize('NFKC')
    );
    const unmaskedNames = readUnmaskedObjectNames(context);
    const found: RequestTimePhrase[] = [];
    for (const span of findQuotedLabelSpans(objectNamesMasked)) {
        if (
            !isBlankedQuotedLabel(objectNamesMasked.slice(span.start, span.end)) ||
            existingPhrases.some((phrase) => phrase.start === span.start && phrase.end === span.end) ||
            !ENDS_AFTER_NAME_INTRODUCER_AND_PUNCTUATION.test(objectNamesMasked.slice(0, span.start))
        ) {
            continue;
        }
        const inner = prompt.slice(span.start + 1, span.end - 1);
        const compatibility = readCompatibilityForm(inner);
        const contentText = compatibility.write(inner);
        const objectSpans = findObjectNameSpans(contentText, unmaskedNames);
        const maskedInner = blankRanges(
            compatibility.write(placeNamesMasked.slice(span.start + 1, span.end - 1)),
            objectSpans
        );
        if (isQuotedContentTimeOrPlace(contentText, maskedInner, placeNames)) {
            found.push({
                kind: 'quoted-time',
                start: span.start,
                end: span.end,
                text: prompt.slice(span.start, span.end),
            });
        }
    }
    return found;
}

function isStandalonePlaceClause(
    clause: ReturnType<typeof getPromptClauses>[number],
    objectMasked: string,
    phrases: readonly RequestTimePhrase[],
    catalog: GroundingCatalog
): boolean {
    const objectMaskedSlice = objectMasked.slice(clause.start, clause.end);
    if (isCommandlessObjectClause(objectMaskedSlice, catalog)) {
        return false;
    }
    if (!STANDALONE_PLACE_CLAUSE.test(objectMaskedSlice.trim())) {
        return false;
    }
    if (!objectMaskedSlice.includes(PROJECT_REFERENCE_MASK_GLYPH)) {
        return true;
    }
    return phrases.some(
        (phrase) => phrase.kind === 'quoted-time' && phrase.start >= clause.start && phrase.start < clause.end
    );
}

function attachLeadingPlaceClauses(
    clauses: ReturnType<typeof getPromptClauses>,
    clauseOwners: ReturnType<typeof readClauseOwners>,
    objectMasked: string,
    phrases: readonly RequestTimePhrase[],
    catalog: GroundingCatalog,
    initialFirstIndex: number
): { firstIndex: number; attachedIndices: Set<number> } {
    let firstIndex = initialFirstIndex;
    const attachedIndices = new Set<number>();
    let idx = firstIndex - 1;
    while (idx >= 0) {
        const candidate = clauses[idx];
        if (candidate === undefined) {
            break;
        }
        const spanningSection = phrases.find(
            (phrase) => phrase.kind === 'section' && phrase.start < candidate.start && phrase.end > candidate.start
        );
        const openIndex = spanningSection
            ? clauses.findLastIndex((clause) => clause.start <= spanningSection.start)
            : idx;
        const openClause = clauses[openIndex];
        if (openIndex < 0 || openClause === undefined || clauseOwners.commands[openIndex] !== undefined) {
            break;
        }
        const prevClause = clauses[openIndex - 1];
        const followsUniversalBut =
            prevClause !== undefined &&
            clauseOwners.commands[openIndex - 1] === undefined &&
            UNIVERSAL_BUT_PREFIX.test(objectMasked.slice(prevClause.start, openClause.start));
        const isBarePlace =
            followsUniversalBut &&
            !isCommandlessObjectClause(objectMasked.slice(openClause.start, openClause.end), catalog) &&
            phrases.some((phrase) => phrase.start < openClause.end && phrase.end > openClause.start);
        if (!isStandalonePlaceClause(openClause, objectMasked, phrases, catalog) && !isBarePlace) {
            break;
        }
        const attachedStart = followsUniversalBut ? openIndex - 1 : openIndex;
        for (let attach = attachedStart; attach <= idx; attach += 1) {
            attachedIndices.add(attach);
        }
        firstIndex = attachedStart;
        idx = attachedStart - 1;
    }
    return { firstIndex, attachedIndices };
}

function selectOwnedClauses(
    prompt: string,
    masked: string,
    objectMasked: string,
    phrases: readonly RequestTimePhrase[],
    scopeStart: number,
    catalog: GroundingCatalog
): OwnedClauseSelection {
    const clauses = getPromptClauses(prompt, masked);
    const ownIndex = clauses.findLastIndex((clause) => clause.start <= scopeStart);
    const own = clauses[ownIndex];
    if (own === undefined) {
        return {
            firstIndex: -1,
            lastIndex: -1,
            ownIndex: -1,
            start: 0,
            end: prompt.length,
            clauses,
            owners: [],
            ownedSpans: [{ start: 0, end: prompt.length }],
            attachedIndices: new Set(),
        };
    }
    const clauseOwners = readClauseOwners(clauses, catalog);
    const ownFirstIndex = findFirstOwnedClause(ownIndex, clauseOwners);
    const lastIndex = findLastOwnedClause(ownIndex, clauseOwners);
    const { firstIndex, attachedIndices } =
        ownFirstIndex === ownIndex
            ? attachLeadingPlaceClauses(clauses, clauseOwners, objectMasked, phrases, catalog, ownFirstIndex)
            : { firstIndex: ownFirstIndex, attachedIndices: new Set<number>() };
    const start = firstIndex === ownIndex ? scopeStart : (clauses[firstIndex]?.start ?? scopeStart);
    const end = clauses[lastIndex]?.end ?? own.end;
    const ownedSpans = clauses.flatMap((clause, index) => {
        const isOwned =
            index >= firstIndex &&
            index <= lastIndex &&
            (clauseOwners.owners[index] === ownIndex || attachedIndices.has(index));
        if (!isOwned) {
            return [];
        }
        const spanStart =
            index === firstIndex && firstIndex === ownIndex ? Math.max(clause.start, scopeStart) : clause.start;
        return [{ start: spanStart, end: clause.end }];
    });
    return {
        firstIndex,
        lastIndex,
        ownIndex,
        start,
        end,
        clauses,
        owners: clauseOwners.owners,
        ownedSpans,
        attachedIndices,
    };
}

function buildStatement(
    objectMasked: string,
    selection: OwnedClauseSelection,
    placePhrases: readonly RequestTimePhrase[]
): string {
    if (selection.ownIndex < 0) {
        return objectMasked;
    }
    const maxPlaceEnd = Math.max(selection.end, ...placePhrases.map((phrase) => phrase.end));
    const notOwned = selection.clauses.filter((clause, index) => {
        if (clause.start >= maxPlaceEnd || clause.end <= selection.start) {
            return false;
        }
        if (index >= selection.firstIndex && index <= selection.lastIndex) {
            if (selection.owners[index] === selection.ownIndex || selection.attachedIndices.has(index)) {
                return false;
            }
        }
        return !placePhrases.some((phrase) => clause.start < phrase.end && phrase.start < clause.end);
    });
    return blankRanges(objectMasked, notOwned, ' ').slice(selection.start, maxPlaceEnd);
}

function isNonPlaceUnresolvedTime(prompt: string, phrase: RequestTimePhrase): boolean {
    const normalized = phrase.text.normalize('NFKC');
    if (NOTE_VALUE_WHOLE.test(normalized) || EXTRA_NOTE_VALUE_WHOLE.test(normalized)) {
        return true;
    }
    const before = prompt.slice(0, phrase.start);
    if (SPELLED_OR_FRACTIONAL_DURATION.test(normalized) && !PLACE_OPENER.test(before)) {
        return true;
    }
    const lowered = normalized.toLowerCase();
    return (
        (lowered === 'beat' && NON_PLACE_BEFORE_BEAT.test(before)) ||
        ((lowered === 'second' || lowered === 'a second') && NON_PLACE_BEFORE_SECOND.test(before))
    );
}

function isPlacePhrase(prompt: string, phrase: RequestTimePhrase): boolean {
    if (ALWAYS_PLACE_KINDS.has(phrase.kind)) {
        return true;
    }
    if (COUNT_OR_CLOCK_KINDS.has(phrase.kind)) {
        return PLACE_OPENER.test(prompt.slice(0, phrase.start));
    }
    return phrase.kind === 'unresolved-time' && !isNonPlaceUnresolvedTime(prompt, phrase);
}

function hasExclusionBeforeRange(beforeRange: string): boolean {
    if (EXCLUSION_DIRECTLY_BEFORE_RANGE.test(beforeRange)) {
        return true;
    }
    const lastBreak = Math.max(
        beforeRange.lastIndexOf(','),
        beforeRange.lastIndexOf(';'),
        beforeRange.lastIndexOf('.'),
        beforeRange.lastIndexOf('\n'),
        beforeRange.lastIndexOf('—'),
        beforeRange.lastIndexOf('–')
    );
    const localClause = lastBreak < 0 ? beforeRange : beforeRange.slice(lastBreak + 1);
    return CLAUSE_ACTION_NEGATION.test(localClause);
}

function resolvePositiveNotesRange(
    statement: string,
    placePhrases: readonly RequestTimePhrase[],
    context: ProjectContext
): RangeBeats | string {
    if (placePhrases.length > 1) {
        const quoted = placePhrases.map((phrase) => `"${phrase.text}"`).join(', ');
        return `Cannot enforce multiple requested time ranges for addNotes (${quoted}); state one positive bar, beat, or section range.`;
    }
    const normalizedStatement = statement.normalize('NFKC');
    const rangePhrases = findRangePhrases(normalizedStatement, context);
    const [rangePhrase] = rangePhrases;
    if (rangePhrases.length !== 1 || rangePhrase === undefined) {
        return `Cannot enforce the requested time phrase "${placePhrases[0]!.text}" for addNotes; state one positive bar, beat, or section range.`;
    }
    if ('refusal' in rangePhrase) {
        return rangePhrase.refusal;
    }
    if (hasExclusionBeforeRange(normalizedStatement.slice(0, rangePhrase.start))) {
        return `Cannot enforce a negated or excluded range ("${placePhrases[0]!.text}") for addNotes; state one positive bar, beat, or section range.`;
    }
    return { startBeat: rangePhrase.startBeat, endBeat: rangePhrase.endBeat };
}

function hasValidClipWindow(clip: ProjectContextClip): boolean {
    const midiOffsetBeats = clip.midiOffsetBeats ?? 0;
    return (
        Number.isFinite(clip.startBeat) &&
        Number.isFinite(clip.endBeat) &&
        Number.isFinite(midiOffsetBeats) &&
        clip.endBeat > clip.startBeat
    );
}

function collectCandidateEvents(notes: readonly unknown[]): CandidateEvent[] {
    const candidateEvents: CandidateEvent[] = [];
    for (const [noteIndex, note] of notes.entries()) {
        if (!isRecord(note)) {
            continue;
        }
        const { startBeat, duration, velocity } = note;
        if (
            typeof startBeat !== 'number' ||
            !Number.isFinite(startBeat) ||
            typeof duration !== 'number' ||
            !Number.isFinite(duration) ||
            duration <= 0
        ) {
            continue;
        }
        candidateEvents.push({
            id: String(noteIndex),
            startBeat,
            duration,
            velocity: typeof velocity === 'number' && Number.isFinite(velocity) ? velocity : 100,
        });
    }
    return candidateEvents;
}

function checkProjectedNotesInRange(
    clip: ProjectContextClip,
    notes: readonly unknown[],
    range: RangeBeats
): string | null {
    const candidateEvents = collectCandidateEvents(notes);
    if (candidateEvents.length === 0) {
        return null;
    }
    const midiOffsetBeats = clip.midiOffsetBeats ?? 0;
    const loopEnabled = clip.loopEnabled ?? false;
    const expansion = projectClipLoopExpansion({
        clipDurationBeats: clip.endBeat - clip.startBeat,
        configuredLoopLengthBeats: clip.loopLength,
        loopEnabled,
    });
    const passGrid = resolveClipLoopPassGrid({
        startBeat: clip.startBeat,
        endBeat: clip.endBeat,
        loopOriginBeat: clip.loopOriginBeat,
        loopEnabled,
        loopLengthBeats: expansion.loopLengthBeats,
        iterationCount: expansion.iterationCount,
    });
    for (let passIndex = 0; passIndex < passGrid.passCount; passIndex += 1) {
        const segments = projectClipMidiEvents({
            events: candidateEvents,
            clipId: clip.id,
            clipStartBeat: clip.startBeat,
            clipEndBeat: clip.endBeat,
            iterationStartBeat: passGrid.firstPassStartBeat + passIndex * expansion.loopLengthBeats,
            loopLengthBeats: expansion.loopLengthBeats,
            midiOffsetBeats,
            loopEnabled,
            loopOriginBeat: clip.loopOriginBeat,
            clipGrooveAlreadyApplied: false,
        });
        for (const segment of segments) {
            const segStart = segment.startBeat;
            const segEnd = segStart + segment.duration;
            const inRange =
                segStart >= range.startBeat - CLIP_LOOP_WINDOW_BEAT_TOLERANCE &&
                segStart < range.endBeat - CLIP_LOOP_WINDOW_BEAT_TOLERANCE &&
                segEnd <= range.endBeat + CLIP_LOOP_WINDOW_BEAT_TOLERANCE;
            if (!inRange) {
                return `Note ${segment.id} sounds at project beats ${String(segStart)} to ${String(segEnd)}, outside the requested range of beats ${String(range.startBeat)} to ${String(range.endBeat)}.`;
            }
        }
    }
    return null;
}

/**
 * When an `addNotes` clause names a timeline place, refuse any note whose sounding extent on any
 * pass leaves that single positive project-beat range, regardless of `plan.scope.targetRanges`.
 * Clauses that name no place return `null` so existing behavior is unchanged.
 */
export function groundStatedNotesRange({
    catalog,
    clipId,
    context,
    notes,
    plannedActionNames,
    prompt,
    scopeStart,
}: GroundStatedNotesRangeInput): string | null {
    const quotedTimeAfterNameIntroducers = !plannedActionNames.some(takesNameOrLabel);
    const { masked, objectMasked, phrases, figures } = readRequestTimePhrases(prompt, context, {
        quotedTimeAfterNameIntroducers,
    });
    const unmaskedNames = readUnmaskedObjectNames(context);
    const isUnmaskedObjectQuote = (phrase: RequestTimePhrase): boolean => {
        if (phrase.kind !== 'quoted-time' || unmaskedNames.length === 0) {
            return false;
        }
        const inner = phrase.text.slice(1, -1);
        const trimmed = readCompatibilityForm(inner).write(inner).trim().toLowerCase();
        return unmaskedNames.some((name) => name.toLowerCase() === trimmed);
    };
    const mergedPhrases = quotedTimeAfterNameIntroducers
        ? [...phrases, ...findQuotedPlacesAfterNameIntroducers(prompt, context, phrases)]
        : phrases;
    const allPhrases = mergedPhrases.filter((phrase) => !isUnmaskedObjectQuote(phrase));
    const selection = selectOwnedClauses(prompt, masked, objectMasked, allPhrases, scopeStart, catalog);
    const inOwnedScope = (item: RequestTimePhrase) =>
        selection.ownedSpans.some((span) => item.start >= span.start && item.start < span.end);
    const placePhrases = [
        ...allPhrases.filter(inOwnedScope).filter((phrase) => isPlacePhrase(prompt, phrase)),
        ...figures.filter(inOwnedScope).filter((figure) => isTimePositionFigure(prompt, figure)),
    ].toSorted((left, right) => left.start - right.start);
    if (placePhrases.length === 0) {
        return null;
    }
    const range = resolvePositiveNotesRange(
        buildStatement(objectMasked, selection, placePhrases),
        placePhrases,
        context
    );
    if (typeof range === 'string') {
        return range;
    }
    if (!Array.isArray(notes) || typeof clipId !== 'string') {
        return null;
    }
    const clip = context.tracks.flatMap((track) => track.clips).find((candidate) => candidate.id === clipId);
    if (clip === undefined || !hasValidClipWindow(clip)) {
        return null;
    }
    return checkProjectedNotesInRange(clip, notes, range);
}
