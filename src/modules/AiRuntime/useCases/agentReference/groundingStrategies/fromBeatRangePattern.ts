/** A stated beat: signed or not, whole, decimal or a bare decimal (".5"). */
const BEAT_NUMBER = String.raw`[+-]?(?:\d+(?:\.\d+)?|\.\d+)`;

/**
 * One stated "from beat N to beat M" (or "through beat M") range, its start and end beats captured in
 * that order. Every reader of a stated beat range builds on this one source, so they read the same forms.
 */
export const FROM_BEAT_RANGE = String.raw`\bfrom\s+beat\s+(${BEAT_NUMBER})\s+(?:to|through)\s+beat\s+(${BEAT_NUMBER})\b`;
