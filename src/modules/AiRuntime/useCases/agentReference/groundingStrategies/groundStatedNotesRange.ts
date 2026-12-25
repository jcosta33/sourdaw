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
import { isTimePositionFigure } from './isTimePositionFigure';
import { readClauseOwners } from './readClauseOwners';
import { readRequestTimePhrases } from './readRequestTimePhrases';
import { NOTE_VALUE_PATTERN } from './readWordedTimePhrases';
import { type RequestTimePhrase } from './requestTimePhrase';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;

type GroundStatedNotesRangeInput = {
    catalog: GroundingCatalog;
    clipId: unknown;
    context: ProjectContext;
    notes: unknown;
    prompt: string;
    scopeStart: number;
};

type OwnedStatement = {
    statement: string;
    ownedSpans: readonly { start: number; end: number }[];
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

/** Prepositions that introduce a timeline place rather than a note duration ("for 2 beats"). */
const PLACE_OPENER =
    /(?:^|\s)(?:in|at|on|over|across|during|from|until|till|before|after|between)(?:\s+the)?(?:\s+(?:first|last|final|next|previous|prior))?\s+$/iu;

const NOTE_VALUE_WHOLE = new RegExp(`^(?:${NOTE_VALUE_PATTERN.source})$`, 'iu');

/** Negations and exclusions before a range, without matching bare "but" ("but only in bars 1 to 2"). */
const EXCLUSION_BEFORE_RANGE =
    /\b(?:not|never|no|none|except|outside|without|excluding|aside\s+from|other\s+than|apart\s+from)\b|n['’]t\b|\b(?:everywhere|everything|anything|all)\s+but\b/iu;

function readOwnedStatement(
    prompt: string,
    masked: string,
    objectMasked: string,
    scopeStart: number,
    catalog: GroundingCatalog
): OwnedStatement {
    const clauses = getPromptClauses(prompt, masked);
    const ownIndex = clauses.findLastIndex((clause) => clause.start <= scopeStart);
    const own = clauses[ownIndex];
    if (own === undefined) {
        return {
            statement: objectMasked,
            ownedSpans: [{ start: 0, end: prompt.length }],
        };
    }
    const clauseOwners = readClauseOwners(clauses, catalog);
    const firstIndex = findFirstOwnedClause(ownIndex, clauseOwners);
    const lastIndex = findLastOwnedClause(ownIndex, clauseOwners);
    const start = firstIndex === ownIndex ? scopeStart : (clauses[firstIndex]?.start ?? scopeStart);
    const end = clauses[lastIndex]?.end ?? own.end;
    const notOwned = clauses.filter(
        (_, index) => index >= firstIndex && index <= lastIndex && clauseOwners.owners[index] !== ownIndex
    );
    const ownedSpans = clauses.flatMap((clause, index) => {
        if (index < firstIndex || index > lastIndex || clauseOwners.owners[index] !== ownIndex) {
            return [];
        }
        const spanStart =
            index === firstIndex && firstIndex === ownIndex ? Math.max(clause.start, scopeStart) : clause.start;
        return [{ start: spanStart, end: clause.end }];
    });
    return {
        statement: blankRanges(objectMasked, notOwned, ' ').slice(start, end),
        ownedSpans,
    };
}

function isPlacePhrase(prompt: string, phrase: RequestTimePhrase): boolean {
    if (ALWAYS_PLACE_KINDS.has(phrase.kind)) {
        return true;
    }
    if (phrase.kind === 'unread-figure') {
        return isTimePositionFigure(prompt, phrase);
    }
    if (COUNT_OR_CLOCK_KINDS.has(phrase.kind)) {
        return PLACE_OPENER.test(prompt.slice(0, phrase.start));
    }
    if (phrase.kind === 'unresolved-time') {
        return !NOTE_VALUE_WHOLE.test(phrase.text.normalize('NFKC'));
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
    prompt,
    scopeStart,
}: GroundStatedNotesRangeInput): string | null {
    const { masked, objectMasked, phrases, figures } = readRequestTimePhrases(prompt, context);
    const { statement, ownedSpans } = readOwnedStatement(prompt, masked, objectMasked, scopeStart, catalog);
    const inOwnedScope = (item: RequestTimePhrase) =>
        ownedSpans.some((span) => item.start >= span.start && item.end <= span.end);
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

    const normalizedStatement = statement.normalize('NFKC');
    const rangePhrases = findRangePhrases(normalizedStatement, context);
    const [rangePhrase] = rangePhrases;
    if (rangePhrases.length !== 1 || rangePhrase === undefined) {
        return `Cannot enforce the requested time phrase "${placePhrases[0]!.text}" for addNotes; state one positive bar, beat, or section range.`;
    }
    if ('refusal' in rangePhrase) {
        return rangePhrase.refusal;
    }
    if (EXCLUSION_BEFORE_RANGE.test(normalizedStatement.slice(0, rangePhrase.start))) {
        return `Cannot enforce a negated or excluded range ("${placePhrases[0]!.text}") for addNotes; state one positive bar, beat, or section range.`;
    }

    if (!Array.isArray(notes) || typeof clipId !== 'string') {
        return null;
    }
    const clip = context.tracks.flatMap((track) => track.clips).find((candidate) => candidate.id === clipId);
    if (clip === undefined || !hasValidClipWindow(clip)) {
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
        const event = {
            id: 'candidate',
            startBeat,
            duration,
            velocity: typeof velocity === 'number' && Number.isFinite(velocity) ? velocity : 100,
        };
        for (let passIndex = 0; passIndex < passGrid.passCount; passIndex += 1) {
            const iterationStartBeat = passGrid.firstPassStartBeat + passIndex * expansion.loopLengthBeats;
            const segments = projectClipMidiEvents({
                events: [event],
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
                    return `Note ${String(noteIndex)} sounds at project beats ${String(segStart)} to ${String(segEnd)}, outside the requested range of beats ${String(rangeStart)} to ${String(rangeEnd)}.`;
                }
            }
        }
    }

    return null;
}
