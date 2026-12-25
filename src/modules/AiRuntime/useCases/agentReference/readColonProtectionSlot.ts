/**
 * Colon-introduced protection lists ("keep these unchanged: Drums, Bass", "do not change: Drums, Bass",
 * "keep: Drums, Bass unchanged"). Structural types keep this file free of a cycle with the slot reader.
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
};

type ColonSlotResult = {
    slot: SlotLike;
    clause: Span;
};

type ColonSlotHelpers = {
    intensifierWords: string;
    findProhibitionCloser: (masked: string, from: number, end: number) => Closer | null;
    readCompleteRange: (masked: string, piece: Span, closer: Closer | null, requiresCloser: boolean) => Span | null;
};

const COLON_GAP = /^\s*:\s*$/u;
const COLON_PLACEHOLDER = /^(?:(?:the\s+following|these|those|them)(?:\s+(?:tracks?|channels?|buses?|groups?))?)?$/iu;

function readCloserRange(closer: Closer | null): Span | null {
    return closer === null ? null : { start: closer.start, end: closer.end };
}

function isColonPlaceholder(text: string, hasCloser: boolean, intensifierWords: string): boolean {
    const trimmed = text.trim();
    const trailingIntensifier = new RegExp(String.raw`(?:^|\s+)${intensifierWords}$`, 'iu');
    const subject = hasCloser ? trimmed.replace(trailingIntensifier, '').trim() : trimmed;
    return COLON_PLACEHOLDER.test(subject);
}

type ColonSlotInput = {
    masked: string;
    piece: PieceLike;
    next: PieceLike | undefined;
    slot: SlotLike;
    helpers: ColonSlotHelpers;
};

type ColonSlotResolved = {
    slot: Omit<SlotLike, 'skipped'> & { skipped: Span | null; clause: Span; lead: LeadKind | null };
    consumedNext: boolean;
};

function canMergeAcrossColon(masked: string, piece: PieceLike, next: PieceLike | undefined): next is PieceLike {
    return (
        next !== undefined &&
        COLON_GAP.test(masked.slice(piece.end, next.start)) &&
        next.lead === null &&
        masked.slice(next.start, next.end).trim() !== ''
    );
}

function readClosedColonSlot(input: ColonSlotInput, next: PieceLike, clause: Span): ColonSlotResult | null {
    const { masked, slot, helpers } = input;
    const isClosed = slot.strict && slot.closer !== null && slot.completeRange !== null;
    if (!isClosed || !isColonPlaceholder(masked.slice(slot.start, slot.end), true, helpers.intensifierWords)) {
        return null;
    }
    return {
        slot: { ...slot, start: next.start, end: next.end, completeRange: clause },
        clause,
    };
}

function readProhibitionColonSlot(input: ColonSlotInput, next: PieceLike, clause: Span): ColonSlotResult | null {
    const { masked, piece, slot, helpers } = input;
    const isOpenProhibition = piece.lead?.kind === 'prohibition' && slot.closer === null;
    if (
        !isOpenProhibition ||
        !isColonPlaceholder(masked.slice(slot.start, slot.end), false, helpers.intensifierWords)
    ) {
        return null;
    }
    const nextCloser = helpers.findProhibitionCloser(masked, next.start, next.end);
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
 * Resolves `slot` across a colon into `next` when `piece` opens a colon list whose body lives in `next`
 * (no lead of its own and non-empty); otherwise returns `slot` and `piece`'s own span unchanged.
 */
function readColonProtectionSlot(input: ColonSlotInput): ColonSlotResolved {
    const { masked, piece, next, slot } = input;
    const lead = piece.lead?.kind ?? null;
    const skipped = slot.skipped ?? null;
    const fallback: ColonSlotResolved = {
        slot: { ...slot, skipped, clause: { start: piece.start, end: piece.end }, lead },
        consumedNext: false,
    };
    if (!canMergeAcrossColon(masked, piece, next)) {
        return fallback;
    }
    const clause: Span = { start: piece.start, end: next.end };
    const merged = readClosedColonSlot(input, next, clause) ?? readProhibitionColonSlot(input, next, clause);
    if (merged === null) {
        return fallback;
    }
    return { slot: { ...merged.slot, skipped, clause: merged.clause, lead }, consumedNext: true };
}

export const colonProtectionSlot = { read: readColonProtectionSlot, readCloserRange } as const;
