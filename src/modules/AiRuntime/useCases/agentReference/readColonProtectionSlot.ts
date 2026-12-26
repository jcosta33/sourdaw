/**
 * Colon-introduced protection lists ("keep these unchanged: Drums, Bass", "keep these unchanged:\nDrums, Bass",
 * "do not change these: Drums, Bass"). Structural types keep this file free of a cycle with the slot reader.
 */
type Span = { start: number; end: number };
type Closer = Span & { word: string };
type LeadKind = 'verb' | 'prohibition' | 'carve-out';
type PieceLike = Span & { lead: { kind: LeadKind; end: number; text: string } | null };
type SlotLike = Span & {
    completeRange: Span | null;
    memberSeparators: Span[];
    strict: boolean;
    closer: string | null;
    closerRange: Span | null;
    exempts: boolean;
    otherwise: boolean;
    skipped?: Span | null;
    letOpened?: boolean;
    headlessVerbless?: boolean;
};

type ColonSlotResult = {
    slot: SlotLike;
    clause: Span;
};

type ColonSlotHelpers = {
    intensifierWords: string;
    findCloser: (masked: string, from: number, end: number, verb: string | null) => Closer | null;
    readCompleteRange: (masked: string, piece: Span, closer: Closer | null, requiresCloser: boolean) => Span | null;
};

type ColonSlotInput = {
    masked: string;
    pieces: readonly PieceLike[];
    index: number;
    slot: SlotLike;
    helpers: ColonSlotHelpers;
};

type ColonSlotResolved = {
    slot: Omit<SlotLike, 'skipped'> & { skipped: Span | null; clause: Span; lead: LeadKind | null };
    consumedCount: number;
};

const COLON_OR_BREAK_GAP = /^[\s:\n]+$/u;
const COLON_PLACEHOLDER_SOURCE = String.raw`(?:the\s+following|these|those|them)(?:\s+(?:tracks?|channels?|buses?|groups?))?`;
const COLON_PLACEHOLDER = new RegExp(String.raw`^(?:${COLON_PLACEHOLDER_SOURCE})?$`, 'iu');
const TRAILING_COLON_PLACEHOLDER = new RegExp(
    String.raw`(?:^|(?:,|\b(?:and|but|then|so|while|whilst))\s+)(${COLON_PLACEHOLDER_SOURCE})$`,
    'iu'
);

function readCloserRange(closer: Closer | null): Span | null {
    return closer === null ? null : { start: closer.start, end: closer.end };
}

function isColonPlaceholder(text: string, hasCloser: boolean, intensifierWords: string): boolean {
    const trimmed = text.trim();
    const trailingIntensifier = new RegExp(String.raw`(?:^|\s+)${intensifierWords}$`, 'iu');
    const subject = hasCloser ? trimmed.replace(trailingIntensifier, '').trim() : trimmed;
    return COLON_PLACEHOLDER.test(subject);
}

/**
 * Finds the first non-empty piece after `pieces[index]` separated only by whitespace, newlines and at least one
 * colon (never `;`, `.`, `!` or `?`). Requires that piece to carry no lead of its own.
 */
function findColonTarget(
    masked: string,
    pieces: readonly PieceLike[],
    index: number
): { next: PieceLike; consumedCount: number } | null {
    const origin = pieces[index];
    if (origin === undefined) {
        return null;
    }
    let crossedColon = false;
    let prevEnd = origin.end;
    for (let cursor = index + 1; cursor < pieces.length; cursor += 1) {
        const candidate = pieces[cursor];
        if (candidate === undefined) {
            return null;
        }
        const gap = masked.slice(prevEnd, candidate.start);
        if (!COLON_OR_BREAK_GAP.test(gap)) {
            return null;
        }
        crossedColon ||= gap.includes(':');
        if (masked.slice(candidate.start, candidate.end).trim() !== '') {
            return crossedColon && candidate.lead === null ? { next: candidate, consumedCount: cursor - index } : null;
        }
        prevEnd = candidate.end;
    }
    return null;
}

/** The trailing non-held closer at the end of `next`, ignoring held-state closers. */
function findTrailingNonHeldCloser(masked: string, next: PieceLike, helpers: ColonSlotHelpers): Closer | null {
    let from = next.start;
    while (from < next.end) {
        const found = helpers.findCloser(masked, from, next.end, null);
        if (found === null) {
            return null;
        }
        if (helpers.readCompleteRange(masked, next, found, true) !== null) {
            return found;
        }
        from = found.end;
    }
    return null;
}

function findTrailingColonClauseStart(
    masked: string,
    slot: SlotLike,
    piece: PieceLike,
    intensifierWords: string
): number | null {
    if (piece.lead !== null) {
        return null;
    }
    const trailingIntensifier = new RegExp(String.raw`(?:^|\s+)${intensifierWords}$`, 'iu');
    const subject = masked.slice(slot.start, slot.end).trimEnd().replace(trailingIntensifier, '').trimEnd();
    const match = TRAILING_COLON_PLACEHOLDER.exec(subject);
    const placeholder = match?.[1];
    if (match === null || placeholder === undefined) {
        return null;
    }
    return slot.start + match.index + match[0].length - placeholder.length;
}

function readClosedColonSlot(input: ColonSlotInput, piece: PieceLike, next: PieceLike): ColonSlotResult | null {
    const { masked, slot, helpers } = input;
    const isClosed = slot.strict && slot.closer !== null && slot.completeRange !== null;
    if (!isClosed) {
        return null;
    }
    let clauseStart = piece.start;
    if (!isColonPlaceholder(masked.slice(slot.start, slot.end), true, helpers.intensifierWords)) {
        const trailingStart = findTrailingColonClauseStart(masked, slot, piece, helpers.intensifierWords);
        if (trailingStart === null) {
            return null;
        }
        clauseStart = trailingStart;
    }
    const clause: Span = { start: clauseStart, end: next.end };
    const trailingCloser = findTrailingNonHeldCloser(masked, next, helpers);
    return {
        slot: { ...slot, start: next.start, end: trailingCloser?.start ?? next.end, completeRange: clause },
        clause,
    };
}

function readProhibitionColonSlot(
    input: ColonSlotInput,
    piece: PieceLike,
    next: PieceLike,
    clause: Span
): ColonSlotResult | null {
    const { masked, slot, helpers } = input;
    const isOpenProhibition = piece.lead?.kind === 'prohibition' && slot.closer === null;
    if (
        !isOpenProhibition ||
        !isColonPlaceholder(masked.slice(slot.start, slot.end), false, helpers.intensifierWords)
    ) {
        return null;
    }
    const nextCloser = helpers.findCloser(masked, next.start, next.end, piece.lead?.text ?? null);
    return {
        slot: {
            ...slot,
            start: next.start,
            end: nextCloser?.start ?? next.end,
            closer: nextCloser?.word ?? null,
            closerRange: readCloserRange(nextCloser),
            completeRange: helpers.readCompleteRange(masked, clause, nextCloser, false),
        },
        clause,
    };
}

/**
 * Resolves `slot` across a colon into the following list piece (including multiline `:\n`) when `piece` opens a
 * placeholder colon list whose body carries no lead of its own; otherwise returns `slot` and `piece`'s span.
 */
function readColonProtectionSlot(input: ColonSlotInput): ColonSlotResolved {
    const { masked, pieces, index, slot } = input;
    const piece = pieces[index];
    if (piece === undefined) {
        return {
            slot: { ...slot, skipped: slot.skipped ?? null, clause: { start: slot.start, end: slot.end }, lead: null },
            consumedCount: 0,
        };
    }
    const lead = piece.lead?.kind ?? null;
    const skipped = slot.skipped ?? null;
    const fallback: ColonSlotResolved = {
        slot: { ...slot, skipped, clause: { start: piece.start, end: piece.end }, lead },
        consumedCount: 0,
    };
    const target = findColonTarget(masked, pieces, index);
    if (target === null) {
        return fallback;
    }
    const clause: Span = { start: piece.start, end: target.next.end };
    const merged =
        readClosedColonSlot(input, piece, target.next) ?? readProhibitionColonSlot(input, piece, target.next, clause);
    if (merged === null) {
        return fallback;
    }
    return { slot: { ...merged.slot, skipped, clause: merged.clause, lead }, consumedCount: target.consumedCount };
}

export const colonProtectionSlot = { read: readColonProtectionSlot, readCloserRange } as const;
