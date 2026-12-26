/**
 * Headless stay-clause helpers: chained stay closers, `let` stay openers, `then` stay lists, and piece splitting.
 * Structural types keep this file free of a cycle with the slot reader it serves.
 */
type Span = { start: number; end: number };
type Closer = Span & { word: string };
type StartKind = 'verb' | 'prohibition' | 'carve-out';
type EventLike = { index: number; end: number; kind: StartKind | 'cut' | 'instruction' | 'let-stay'; cutAt: number };
type LeadLike = { kind: StartKind; end: number; text: string } | null;
type PieceResult = Span & {
    lead: LeadLike;
    memberSeparators: Span[];
    skipped: Span | null;
    letEnd: number | null;
};

const LET_OPENER = /\blet\b(?!['’]s\b)/giu;
const LAST_WITH = /\bwith\s+(?![\s\S]*\bwith\s)/iu;

function isThenCut(masked: string, event: EventLike): boolean {
    return event.kind === 'cut' && masked.slice(event.index, event.end).toLowerCase() === 'then';
}

/**
 * The last closer of a protection list. A closed member followed by a member separator and another member that closes
 * under the same pattern continues the list, so the slot ends at the last such closer.
 */
function findLastListCloser(input: {
    masked: string;
    from: number;
    end: number;
    findCloser: (masked: string, from: number, end: number) => Closer | null;
    continuesList: (between: string) => boolean;
}): Closer | null {
    const { masked, from, end, findCloser, continuesList } = input;
    let last = findCloser(masked, from, end);
    while (last !== null) {
        const next = findCloser(masked, last.end, end);
        if (next === null || !continuesList(masked.slice(last.end, next.start))) {
            return last;
        }
        last = next;
    }
    return null;
}

function findLetSearchEnd(input: {
    masked: string;
    events: readonly EventLike[];
    letEnd: number;
    clauseEnd: number;
    hasAnyCloser: (masked: string, from: number, end: number) => boolean;
}): number {
    const { masked, events, letEnd, clauseEnd, hasAnyCloser } = input;
    for (const event of events) {
        if (event.index < letEnd) {
            continue;
        }
        if (event.index >= clauseEnd) {
            return clauseEnd;
        }
        if (!isThenCut(masked, event) || hasAnyCloser(masked, letEnd, Math.max(letEnd, event.cutAt))) {
            return Math.max(letEnd, event.cutAt);
        }
    }
    return clauseEnd;
}

/**
 * Emits `let-stay` events for `\blet\b` openers that head a stay clause: at an opening position, not title-cased
 * inside a sentence, not inside a longer start, and followed in the same clause (before any hard boundary, non-`then`
 * event, or `then` cut after an earlier closer) by a headless closer preceded by a stay verb (never copula `be`).
 */
function collectLetStayEvents(input: {
    masked: string;
    events: readonly EventLike[];
    clauseEndAfter: (masked: string, index: number) => number;
    insideStart: (index: number) => boolean;
    opensTitleCasedPhrase: (masked: string, index: number) => boolean;
    opensInstruction: (masked: string, index: number) => boolean;
    joiningAndStart: (masked: string, index: number) => number;
    hasAnyCloser: (masked: string, from: number, end: number) => boolean;
    findHeadlessCloser: (masked: string, from: number, end: number) => Closer | null;
    stayVerbBefore: RegExp;
}): Array<{ index: number; end: number; kind: 'let-stay'; cutAt: number }> {
    const { masked, events, hasAnyCloser, findHeadlessCloser, stayVerbBefore } = input;
    const results: Array<{ index: number; end: number; kind: 'let-stay'; cutAt: number }> = [];
    for (const match of masked.matchAll(LET_OPENER)) {
        const index = match.index;
        const end = index + match[0].length;
        if (
            input.insideStart(index) ||
            input.opensTitleCasedPhrase(masked, index) ||
            !input.opensInstruction(masked, index)
        ) {
            continue;
        }
        const searchEnd = findLetSearchEnd({
            masked,
            events,
            letEnd: end,
            clauseEnd: input.clauseEndAfter(masked, end),
            hasAnyCloser,
        });
        const closer = findHeadlessCloser(masked, end, searchEnd);
        if (closer === null || !stayVerbBefore.test(masked.slice(end, closer.start))) {
            continue;
        }
        results.push({ index, end, kind: 'let-stay', cutAt: input.joiningAndStart(masked, index) });
    }
    return results;
}

/**
 * Whether a `then` cut in a headless piece continues a stay list rather than ending the clause before it.
 * Cuts after an instruction, before blank or action-stating text, after an earlier closer, or with no closer ahead.
 */
function continuesThenStayList(input: {
    masked: string;
    events: readonly EventLike[];
    eventIndex: number;
    contentStart: number;
    afterInstruction: boolean;
    statesAction: (member: string) => boolean;
    hasMemberText: (text: string) => boolean;
    hasAnyCloser: (masked: string, from: number, end: number) => boolean;
    findHeadlessCloser: (masked: string, from: number, end: number) => Closer | null;
}): boolean {
    const { masked, events, eventIndex, contentStart, afterInstruction, statesAction, hasMemberText } = input;
    const { hasAnyCloser, findHeadlessCloser } = input;
    const event = events[eventIndex];
    if (event === undefined || afterInstruction) {
        return false;
    }
    const before = masked.slice(contentStart, event.index);
    if (!hasMemberText(before) || statesAction(before)) {
        return false;
    }
    if (hasAnyCloser(masked, contentStart, event.index)) {
        return false;
    }
    let nextBoundary = masked.length;
    for (let cursor = eventIndex + 1; cursor < events.length; cursor += 1) {
        const candidate = events[cursor];
        if (candidate === undefined || isThenCut(masked, candidate) || candidate.index < event.end) {
            continue;
        }
        nextBoundary = Math.max(event.end, candidate.cutAt);
        break;
    }
    return findHeadlessCloser(masked, event.end, nextBoundary) !== null;
}

type SplitState = {
    cursor: number;
    lead: LeadLike;
    memberSeparators: Span[];
    skipped: Span | null;
    letEnd: number | null;
    afterInstruction: boolean;
};

type SplitInput = {
    masked: string;
    events: readonly EventLike[];
    continuesOpenProtection: (masked: string, event: EventLike, lead: LeadLike) => boolean;
    findVerbCloser: (masked: string, from: number, end: number, verb: string) => Closer | null;
    statesAction: (member: string) => boolean;
    hasMemberText: (text: string) => boolean;
    hasAnyCloser: (masked: string, from: number, end: number) => boolean;
    findHeadlessCloser: (masked: string, from: number, end: number) => Closer | null;
    afterThenCut: (masked: string, pieces: readonly Span[], event: EventLike) => Span | null;
};

function keepsThenSeparator(input: SplitInput, state: SplitState, eventIndex: number, event: EventLike): boolean {
    if (!isThenCut(input.masked, event)) {
        return false;
    }
    if (state.lead?.kind === 'verb') {
        return input.findVerbCloser(input.masked, state.lead.end, event.index, state.lead.text) === null;
    }
    if (state.lead !== null) {
        return false;
    }
    return continuesThenStayList({
        masked: input.masked,
        events: input.events,
        eventIndex,
        contentStart: state.letEnd ?? state.cursor,
        afterInstruction: state.afterInstruction,
        statesAction: input.statesAction,
        hasMemberText: input.hasMemberText,
        hasAnyCloser: input.hasAnyCloser,
        findHeadlessCloser: input.findHeadlessCloser,
    });
}

function nextSplitState(input: SplitInput, pieces: readonly PieceResult[], event: EventLike): SplitState {
    const { masked, afterThenCut } = input;
    if (event.kind === 'cut' || event.kind === 'instruction') {
        return {
            cursor: event.end,
            lead: null,
            memberSeparators: [],
            skipped: afterThenCut(masked, pieces, event),
            letEnd: null,
            afterInstruction: event.kind === 'instruction',
        };
    }
    if (event.kind === 'let-stay') {
        return {
            cursor: event.index,
            lead: null,
            memberSeparators: [],
            skipped: null,
            letEnd: event.end,
            afterInstruction: false,
        };
    }
    return {
        cursor: event.index,
        lead: { kind: event.kind, end: event.end, text: masked.slice(event.index, event.end) },
        memberSeparators: [],
        skipped: afterThenCut(masked, pieces, event),
        letEnd: null,
        afterInstruction: false,
    };
}

/** Cuts the text at boundaries, instruction verbs, conjunctions, `let-stay` openers, and protection starts. */
function splitPieces(input: SplitInput): PieceResult[] {
    const { masked, events } = input;
    const pieces: PieceResult[] = [];
    let state: SplitState = {
        cursor: 0,
        lead: null,
        memberSeparators: [],
        skipped: null,
        letEnd: null,
        afterInstruction: false,
    };
    for (let eventIndex = 0; eventIndex < events.length; eventIndex += 1) {
        const event = events[eventIndex];
        if (event === undefined || event.index < state.cursor) {
            continue;
        }
        if (input.continuesOpenProtection(masked, event, state.lead)) {
            continue;
        }
        if (keepsThenSeparator(input, state, eventIndex, event)) {
            state.memberSeparators.push({ start: event.index, end: event.end });
            continue;
        }
        pieces.push({
            start: state.cursor,
            end: Math.max(state.cursor, event.cutAt),
            lead: state.lead,
            memberSeparators: state.memberSeparators,
            skipped: state.skipped,
            letEnd: state.letEnd,
        });
        state = nextSplitState(input, pieces, event);
    }
    pieces.push({
        start: state.cursor,
        end: masked.length,
        lead: state.lead,
        memberSeparators: state.memberSeparators,
        skipped: state.skipped,
        letEnd: state.letEnd,
    });
    return pieces;
}

type HeadlessSlotResult = Span & {
    completeRange: Span | null;
    memberSeparators: Span[];
    strict: boolean;
    closer: string | null;
    closerRange: Span | null;
    exempts: boolean;
    otherwise: boolean;
    skipped: Span | null;
    letOpened?: boolean;
    headlessVerbless?: boolean;
};

/** Reads a headless stay slot (`lead === null`), including chained stay clauses and `let`-opened stay lists. */
function readHeadlessStaySlot(input: {
    masked: string;
    piece: PieceResult;
    stateVerbs: RegExp;
    stayVerbBefore: RegExp;
    stayVerbPattern: RegExp;
    heldStateWord: RegExp;
    opensWithProtectionVerb: (text: string) => boolean;
    findHeadlessCloser: (masked: string, from: number, end: number) => Closer | null;
    findLastHeadlessCloser: (masked: string, from: number, end: number) => Closer | null;
    readCompleteRange: (masked: string, piece: Span, closer: Closer | null, requiresCloser: boolean) => Span | null;
    skippedThrough: (piece: Span & { skipped: Span | null }, subjectStart: number) => Span | null;
}): HeadlessSlotResult | null {
    const { masked, piece } = input;
    const contentStart = piece.letEnd ?? piece.start;
    const firstCloser = input.findHeadlessCloser(masked, contentStart, piece.end);
    if (firstCloser === null || input.opensWithProtectionVerb(masked.slice(piece.start, piece.end))) {
        return null;
    }
    const closer = input.findLastHeadlessCloser(masked, contentStart, piece.end);
    if (closer === null) {
        return null;
    }
    const beforeFirst = masked.slice(contentStart, firstCloser.start);
    const withEnd = LAST_WITH.exec(beforeFirst);
    const start = contentStart + (withEnd === null ? 0 : withEnd.index + withEnd[0].length);
    const beforeLast = masked.slice(start, closer.start);
    const end = closer.start - (input.stateVerbs.exec(beforeLast)?.[0].length ?? 0);
    const slot: HeadlessSlotResult = {
        memberSeparators: piece.memberSeparators,
        exempts: false,
        otherwise: false,
        start,
        end: Math.max(start, end),
        completeRange: input.readCompleteRange(masked, piece, closer, true),
        strict: true,
        closer: closer.word,
        closerRange: { start: closer.start, end: closer.end },
        skipped: input.skippedThrough({ start: contentStart, end: piece.end, skipped: piece.skipped }, start),
    };
    if (piece.letEnd !== null) {
        slot.letOpened = true;
    } else if (
        input.heldStateWord.test(closer.word) &&
        !input.stayVerbBefore.test(beforeLast) &&
        !input.stayVerbPattern.test(masked.slice(piece.start, closer.start))
    ) {
        slot.headlessVerbless = true;
    }
    return slot;
}

export const staySlot = {
    findLastListCloser,
    collectLetStayEvents,
    splitPieces,
    readHeadlessStaySlot,
} as const;
