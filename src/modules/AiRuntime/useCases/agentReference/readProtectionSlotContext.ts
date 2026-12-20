/**
 * What the text around a protection slot says about it. The types are structural, so this file imports nothing from the
 * slot reader it serves.
 */
type Span = { start: number; end: number };
type PieceLike = Span & { lead: { kind: string; end: number } | null };

/** The text a `then` cut leaves between two pieces: the word, with an optional `and` or comma before it. */
const THEN_GAP = /^[\s,]*(?:and[\s,]+)?then$/iu;
/** An ellipsis: its last dot is the hard boundary that cut the text, the dots before it belong to the clause before. */
const ELLIPSIS_END = /\.\.\s*$/u;
/** A carve-out of what the request itself does ("other than that", "besides that"), which reads as `otherwise`. */
const CARVE_OUT_OF_REQUEST = /^[\s,]*(?:that|this)[\s,]*$/iu;

/**
 * Whether `otherwise` qualifies a protection: inside it, alone in the piece right before it ("but otherwise
 * leave the Drums alone"), or as a carve-out of the request right before or after it ("other than that leave
 * the Drums alone", "leave the Drums alone besides that").
 */
function readsOtherwise(masked: string, pieces: readonly PieceLike[], index: number): boolean {
    function isCarveOutOfRequest(piece: PieceLike | undefined): boolean {
        return piece?.lead?.kind === 'carve-out' && CARVE_OUT_OF_REQUEST.test(masked.slice(piece.lead.end, piece.end));
    }
    const before = pieces[index - 1];
    const own = pieces[index];
    return (
        (own !== undefined && /\botherwise\b/iu.test(masked.slice(own.start, own.end))) ||
        (before !== undefined && /^[\s,]*otherwise[\s,]*$/iu.test(masked.slice(before.start, before.end))) ||
        isCarveOutOfRequest(before) ||
        isCarveOutOfRequest(pieces[index + 1])
    );
}

/** A piece that holds nothing but spaces and commas: another cut ("but", "so", a second `then`) left it behind. */
const BLANK_PIECE = /^[\s,]*$/u;
/** The marks that end a sentence; a full stop counts too unless it is the last dot of an ellipsis. */
const HARD_MARK = /[;:\n!?]/u;

/** Whether the cut text between two pieces ends a sentence: a hard mark, or a full stop that is no ellipsis. */
function endsSentenceBetween(masked: string, from: number, to: number): boolean {
    const gap = masked.slice(from, to);
    return HARD_MARK.test(gap) || (gap.includes('.') && !ELLIPSIS_END.test(masked.slice(0, to)));
}

/** Whether the piece at `index` holds nothing and no hard boundary separates it from the piece before it. */
function isBlankJoinedToPrevious(masked: string, pieces: readonly Span[], index: number): boolean {
    const piece = pieces[index];
    const before = pieces[index - 1];
    return (
        piece !== undefined &&
        before !== undefined &&
        BLANK_PIECE.test(masked.slice(piece.start, piece.end)) &&
        !endsSentenceBetween(masked, before.end, piece.start)
    );
}

/**
 * The stretch a `then` cut ends, when `event` is that cut: from the start of the piece before it to that piece's end.
 * The slot reader starts the piece after the cut at the text behind it, so a name in this stretch is left out of the
 * subject list. Only the word itself (with an optional `and` or comma) may stand between the two, so a hard boundary
 * (`;`, a full stop) that separates them leaves no stretch. Another cut right before the `then` ("but then", "so
 * then", "then, then", an ellipsis) leaves a blank piece, so the stretch reaches back across every such blank piece,
 * whatever cut produced it, but never past a hard boundary. An ellipsis ends no sentence for this reading.
 */
function afterThenCut(
    masked: string,
    pieces: readonly Span[],
    event: { kind: string; index: number; end: number }
): Span | null {
    const previous = pieces.at(-1);
    const isThen = event.kind === 'cut' && masked.slice(event.index, event.end).toLowerCase() === 'then';
    if (!isThen || previous === undefined || !THEN_GAP.test(masked.slice(previous.end, event.end))) {
        return null;
    }
    let start = previous.start;
    for (let index = pieces.length - 1; index > 0 && isBlankJoinedToPrevious(masked, pieces, index); index -= 1) {
        start = pieces[index - 1]?.start ?? start;
    }
    return { start, end: previous.end };
}

/** The stretch of both, from the earlier start to the later end, or the one that exists. */
function unite(first: Span | null, second: Span | null): Span | null {
    if (first === null || second === null) {
        return first ?? second;
    }
    return { start: Math.min(first.start, second.start), end: Math.max(first.end, second.end) };
}

/**
 * What a slot with no opening words skipped: the stretch its piece's `then` cut ended, and any text its subject reading
 * started after (`with`, `together with`), which makes the subject start later than the piece does.
 */
function skippedThrough(piece: Span & { skipped: Span | null }, subjectStart: number): Span | null {
    const byWith = subjectStart > piece.start ? { start: piece.start, end: subjectStart } : null;
    return unite(piece.skipped, byWith);
}

export const protectionSlotContext = { readsOtherwise, afterThenCut, skippedThrough } as const;
