import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';
import { projectClipMidiEvents } from '#/modules/MIDI/useCases';
import { CLIP_LOOP_WINDOW_BEAT_TOLERANCE, resolveClipLoopPassGrid } from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';
import { isRecord } from '#/utils/structuralEquality';

import { type ProjectContext, type ProjectContextClip } from '../../../models/ProjectContext';
import { blankRanges } from '../blankRanges';

import { findFirstOwnedClause } from './findFirstOwnedClause';
import { findLastOwnedClause } from './findLastOwnedClause';
import { findRangePhrases } from './findRangePhrases';
import { getPromptClauses } from './getPromptClauses';
import { isCommandlessObjectClause } from './isCommandlessObjectClause';
import { isTimePositionFigure } from './isTimePositionFigure';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { readClauseOwners } from './readClauseOwners';
import { readRequestTimePhrases } from './readRequestTimePhrases';
import { NOTE_VALUE_PATTERN } from './readWordedTimePhrases';
import { takesNameOrLabel } from './refuseUnconsumedTimePhrases';
import { type RequestTimePhrase } from './requestTimePhrase';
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

type OwnedSpan = { start: number; end: number };

type OwnedClauseSelection = {
    firstIndex: number;
    lastIndex: number;
    ownIndex: number;
    start: number;
    end: number;
    clauses: ReturnType<typeof getPromptClauses>;
    owners: readonly (number | null)[];
    ownedSpans: readonly OwnedSpan[];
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

const OPENER_MODIFIERS = 'first|last|final|next|previous|prior|second|third|fourth|opening|middle|closing';

const EXTENDED_OPENER_MODIFIERS = `${OPENER_MODIFIERS}|remaining|entire|whole`;

/** Prepositions that introduce a timeline place rather than a bare duration ("for 2 beats"). */
const PLACE_OPENER = new RegExp(
    String.raw`(?:^|\s)(?:(?:${OPENER_PREPOSITIONS})(?:\s+(?:the|a|an))?(?:\s+${OPENER_HEDGES})?(?:\s+(?:${EXTENDED_OPENER_MODIFIERS}))?|for\s+the\s+(?:${OPENER_MODIFIERS}))\s+$`,
    'iu'
);

const STANDALONE_PLACE_CLAUSE =
    /^(?:only\s+|just\s+)?(?:in|at|on|over|across|during|from|until|till|before|after|between|outside|except)\b/iu;

const NOTE_VALUE_WHOLE = new RegExp(`^(?:${NOTE_VALUE_PATTERN.source})$`, 'iu');

const EXTRA_NOTE_VALUE_WHOLE = /^(?:dotted\s+)?(?:64th|1\/(?:2|4|8|16|32|64))[-\s]+notes?(?:[-\s]+triplets?)?$/iu;

const SPELLED_OR_FRACTIONAL_DURATION =
    /^(?:(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)[-\s]+(?:bars?|beats?|measures?)|(?:half|quarter|third|eighth|sixteenth)\s+(?:of\s+)?(?:an?|the)\s+(?:bar|beat|measure))$/iu;

const NON_PLACE_BEFORE_BEAT = /\b(?:every|steady)\s+$/iu;

const NON_PLACE_BEFORE_SECOND = /\bwait\s+(?:a\s+)?$/iu;

/** Negations and exclusions directly before a range, without matching bare "but" or unrelated negations. */
const EXCLUSION_DIRECTLY_BEFORE_RANGE =
    /(?:(?:\b(?:not|never|no|none|nothing|nowhere|neither|except|outside|without|excluding|omitting|leaving\s+out|save\s+for|barring|skip(?:ping)?|avoid(?:ing)?|rather\s+than|instead\s+of|aside\s+from|other\s+than|apart\s+from|zero\s+notes)|n['’]t|\b(?:everywhere|everything|anything|anywhere|all)\s+but)\s+(?:(?:only|just|notes?|any|anything|put|putting|add|adding|place|placing|write|writing)\s+)*)$/iu;

const CLAUSE_ACTION_NEGATION =
    /(?:^|[,;.\n—])\s*(?:please\s+)?(?:do\s+not|don['’]t|never)\s+(?:add|put|place|write)\b/iu;

function isStandalonePlaceClause(
    clause: ReturnType<typeof getPromptClauses>[number],
    objectMasked: string,
    phrases: readonly RequestTimePhrase[],
    catalog: GroundingCatalog
): boolean {
    if (isCommandlessObjectClause(clause.masked, catalog)) {
        return false;
    }
    const objectMaskedSlice = objectMasked.slice(clause.start, clause.end);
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
    let firstIndex = findFirstOwnedClause(ownIndex, clauseOwners);
    const lastIndex = findLastOwnedClause(ownIndex, clauseOwners);
    const attachedIndices = new Set<number>();

    if (firstIndex === ownIndex) {
        let idx = firstIndex - 1;
        while (idx >= 0 && clauseOwners.commands[idx] === undefined) {
            const candidate = clauses[idx];
            if (candidate === undefined || !isStandalonePlaceClause(candidate, objectMasked, phrases, catalog)) {
                break;
            }
            attachedIndices.add(idx);
            firstIndex = idx;
            idx -= 1;
        }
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
    if (lowered === 'beat' && NON_PLACE_BEFORE_BEAT.test(before)) {
        return true;
    }
    if ((lowered === 'second' || lowered === 'a second') && NON_PLACE_BEFORE_SECOND.test(before)) {
        return true;
    }
    return false;
}

function isPlacePhrase(prompt: string, phrase: RequestTimePhrase): boolean {
    if (ALWAYS_PLACE_KINDS.has(phrase.kind)) {
        return true;
    }
    if (COUNT_OR_CLOCK_KINDS.has(phrase.kind)) {
        return PLACE_OPENER.test(prompt.slice(0, phrase.start));
    }
    if (phrase.kind === 'unresolved-time') {
        return !isNonPlaceUnresolvedTime(prompt, phrase);
    }
    return false;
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

function hasExclusionBeforeRange(beforeRange: string): boolean {
    return EXCLUSION_DIRECTLY_BEFORE_RANGE.test(beforeRange) || CLAUSE_ACTION_NEGATION.test(beforeRange);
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
    const { masked, objectMasked, phrases, figures } = readRequestTimePhrases(prompt, context, {
        quotedTimeAfterNameIntroducers: !plannedActionNames.some(takesNameOrLabel),
    });
    const selection = selectOwnedClauses(prompt, masked, objectMasked, phrases, scopeStart, catalog);
    const inOwnedScope = (item: RequestTimePhrase) =>
        selection.ownedSpans.some((span) => item.start >= span.start && item.start < span.end);
    const placePhrases = [
        ...phrases.filter(inOwnedScope).filter((phrase) => isPlacePhrase(prompt, phrase)),
        ...figures.filter(inOwnedScope).filter((figure) => isTimePositionFigure(prompt, figure)),
    ].toSorted((left, right) => left.start - right.start);

    if (placePhrases.length === 0) {
        return null;
    }
    if (placePhrases.length > 1) {
        const quoted = placePhrases.map((phrase) => `"${phrase.text}"`).join(', ');
        return `Cannot enforce multiple requested time ranges for addNotes (${quoted}); state one positive bar, beat, or section range.`;
    }

    const statement = buildStatement(objectMasked, selection, placePhrases);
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

    if (!Array.isArray(notes) || typeof clipId !== 'string') {
        return null;
    }
    const clip = context.tracks.flatMap((track) => track.clips).find((candidate) => candidate.id === clipId);
    if (clip === undefined || !hasValidClipWindow(clip)) {
        return null;
    }

    const candidateEvents: Array<{ id: string; startBeat: number; duration: number; velocity: number }> = [];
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

    const { startBeat: rangeStart, endBeat: rangeEnd } = rangePhrase;
    for (let passIndex = 0; passIndex < passGrid.passCount; passIndex += 1) {
        const iterationStartBeat = passGrid.firstPassStartBeat + passIndex * expansion.loopLengthBeats;
        const segments = projectClipMidiEvents({
            events: candidateEvents,
            clipId: clip.id,
            clipStartBeat: clip.startBeat,
            clipEndBeat: clip.endBeat,
            iterationStartBeat,
            loopLengthBeats: expansion.loopLengthBeats,
            midiOffsetBeats,
            loopEnabled,
            loopOriginBeat: clip.loopOriginBeat,
            clipGrooveAlreadyApplied: false,
        });
        for (const segment of segments) {
            const segStart = segment.startBeat;
            const segEnd = segStart + segment.duration;
            const startsInRange =
                segStart >= rangeStart - CLIP_LOOP_WINDOW_BEAT_TOLERANCE &&
                segStart < rangeEnd - CLIP_LOOP_WINDOW_BEAT_TOLERANCE;
            const endsInRange = segEnd <= rangeEnd + CLIP_LOOP_WINDOW_BEAT_TOLERANCE;
            if (!startsInRange || !endsInRange) {
                return `Note ${segment.id} sounds at project beats ${String(segStart)} to ${String(segEnd)}, outside the requested range of beats ${String(rangeStart)} to ${String(rangeEnd)}.`;
            }
        }
    }

    return null;
}
