import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';
import { projectClipMidiEvents } from '#/modules/MIDI/useCases';
import { CLIP_LOOP_WINDOW_BEAT_TOLERANCE, resolveClipLoopPassGrid } from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';
import { isRecord } from '#/utils/structuralEquality';

import { type ProjectContext, type ProjectContextClip } from '../../../models/ProjectContext';
import { blankRanges } from '../blankRanges';

import { findFirstOwnedClause } from './findFirstOwnedClause';
import { findLastOwnedClause } from './findLastOwnedClause';
import { findQuotedPlacesAfterNameIntroducers } from './findQuotedPlacesAfterNameIntroducers';
import { findRangePhrases, type RangeBeats } from './findRangePhrases';
import { getPromptClauses } from './getPromptClauses';
import { isCommandlessObjectClause } from './isCommandlessObjectClause';
import { isTimePositionFigure } from './isTimePositionFigure';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { readClauseOwners } from './readClauseOwners';
import { readCompatibilityForm } from './readCompatibilityForm';
import { readRequestTimePhrases } from './readRequestTimePhrases';
import { NOTE_VALUE_PATTERN } from './readWordedTimePhrases';
import { type RequestTimePhrase } from './requestTimePhrase';
import { takesNameOrLabel } from './takesNameOrLabel';
import { POSITION_HEDGES, TIME_POSITION_PREPOSITIONS } from './timePositionPrepositions';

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

function readUnmaskedObjectNames(context: ProjectContext): string[] {
    const deviceNames = context.tracks.flatMap((track) => track.devices.flatMap((device) => device.name ?? []));
    const laneNames = (context.automationLanes ?? []).map((lane) => lane.name);
    const layerNames = (context.adjustmentLayers ?? []).map((layer) => layer.name);
    return [...deviceNames, ...laneNames, ...layerNames]
        .map((name) => name.normalize('NFKC').trim())
        .filter((name) => name.length > 0)
        .toSorted((left, right) => right.length - left.length);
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

type AttachLeadingPlaceClausesInput = {
    clauses: ReturnType<typeof getPromptClauses>;
    clauseOwners: ReturnType<typeof readClauseOwners>;
    objectMasked: string;
    phrases: readonly RequestTimePhrase[];
    catalog: GroundingCatalog;
    initialFirstIndex: number;
};

type SelectOwnedClausesInput = {
    prompt: string;
    masked: string;
    objectMasked: string;
    phrases: readonly RequestTimePhrase[];
    scopeStart: number;
    catalog: GroundingCatalog;
};

function findSpanningClauseOpenIndex(
    clauses: ReturnType<typeof getPromptClauses>,
    phrases: readonly RequestTimePhrase[],
    idx: number,
    clauseStart: number
): number {
    const spanningSection = phrases.find(
        (phrase) => phrase.kind === 'section' && phrase.start < clauseStart && phrase.end > clauseStart
    );
    if (spanningSection === undefined) {
        return idx;
    }
    return clauses.findLastIndex((clause) => clause.start <= spanningSection.start);
}

function readPrecedingPlaceStart(input: AttachLeadingPlaceClausesInput, openIndex: number): number | null {
    const openClause = input.clauses[openIndex];
    if (openIndex < 0 || openClause === undefined || input.clauseOwners.commands[openIndex] !== undefined) {
        return null;
    }
    const prevClause = input.clauses[openIndex - 1];
    const followsUniversalBut =
        prevClause !== undefined &&
        input.clauseOwners.commands[openIndex - 1] === undefined &&
        UNIVERSAL_BUT_PREFIX.test(input.objectMasked.slice(prevClause.start, openClause.start));
    const isBarePlace =
        followsUniversalBut &&
        !isCommandlessObjectClause(input.objectMasked.slice(openClause.start, openClause.end), input.catalog) &&
        input.phrases.some((phrase) => phrase.start < openClause.end && phrase.end > openClause.start);
    if (!isStandalonePlaceClause(openClause, input.objectMasked, input.phrases, input.catalog) && !isBarePlace) {
        return null;
    }
    return followsUniversalBut ? openIndex - 1 : openIndex;
}

function attachLeadingPlaceClauses(input: AttachLeadingPlaceClausesInput): {
    firstIndex: number;
    attachedIndices: Set<number>;
} {
    let firstIndex = input.initialFirstIndex;
    const attachedIndices = new Set<number>();
    let idx = firstIndex - 1;
    while (idx >= 0) {
        const candidate = input.clauses[idx];
        if (candidate === undefined) {
            break;
        }
        const openIndex = findSpanningClauseOpenIndex(input.clauses, input.phrases, idx, candidate.start);
        const attachedStart = readPrecedingPlaceStart(input, openIndex);
        if (attachedStart === null) {
            break;
        }
        for (let attach = attachedStart; attach <= idx; attach += 1) {
            attachedIndices.add(attach);
        }
        firstIndex = attachedStart;
        idx = attachedStart - 1;
    }
    return { firstIndex, attachedIndices };
}

function selectOwnedClauses({
    prompt,
    masked,
    objectMasked,
    phrases,
    scopeStart,
    catalog,
}: SelectOwnedClausesInput): OwnedClauseSelection {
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
    let firstIndex = ownFirstIndex;
    let attachedIndices = new Set<number>();
    if (ownFirstIndex === ownIndex) {
        const attached = attachLeadingPlaceClauses({
            clauses,
            clauseOwners,
            objectMasked,
            phrases,
            catalog,
            initialFirstIndex: ownFirstIndex,
        });
        firstIndex = attached.firstIndex;
        attachedIndices = attached.attachedIndices;
    }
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
    const [firstPlace] = placePhrases;
    const label = firstPlace?.text ?? '';
    const normalizedStatement = statement.normalize('NFKC');
    const rangePhrases = findRangePhrases(normalizedStatement, context);
    const [rangePhrase] = rangePhrases;
    if (rangePhrases.length !== 1 || rangePhrase === undefined) {
        return `Cannot enforce the requested time phrase "${label}" for addNotes; state one positive bar, beat, or section range.`;
    }
    if ('refusal' in rangePhrase) {
        return rangePhrase.refusal;
    }
    if (hasExclusionBeforeRange(normalizedStatement.slice(0, rangePhrase.start))) {
        return `Cannot enforce a negated or excluded range ("${label}") for addNotes; state one positive bar, beat, or section range.`;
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
    function isUnmaskedObjectQuote(phrase: RequestTimePhrase): boolean {
        if (phrase.kind !== 'quoted-time' || unmaskedNames.length === 0) {
            return false;
        }
        const inner = phrase.text.slice(1, -1);
        const trimmed = readCompatibilityForm(inner).write(inner).trim().toLowerCase();
        return unmaskedNames.some((name) => name.toLowerCase() === trimmed);
    }
    let mergedPhrases: readonly RequestTimePhrase[] = phrases;
    if (quotedTimeAfterNameIntroducers) {
        mergedPhrases = [
            ...phrases,
            ...findQuotedPlacesAfterNameIntroducers({
                prompt,
                context,
                existingPhrases: phrases,
                unmaskedNames,
                rangeModifiers: EXTENDED_OPENER_MODIFIERS,
            }),
        ];
    }
    const allPhrases = mergedPhrases.filter((phrase) => !isUnmaskedObjectQuote(phrase));
    const selection = selectOwnedClauses({
        prompt,
        masked,
        objectMasked,
        phrases: allPhrases,
        scopeStart,
        catalog,
    });
    function inOwnedScope(item: RequestTimePhrase): boolean {
        return selection.ownedSpans.some((span) => item.start >= span.start && item.start < span.end);
    }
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
