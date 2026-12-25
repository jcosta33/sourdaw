const UNITS: Readonly<Record<string, number>> = {
    zero: 0,
    one: 1,
    two: 2,
    three: 3,
    four: 4,
    five: 5,
    six: 6,
    seven: 7,
    eight: 8,
    nine: 9,
    ten: 10,
    eleven: 11,
    twelve: 12,
    thirteen: 13,
    fourteen: 14,
    fifteen: 15,
    sixteen: 16,
    seventeen: 17,
    eighteen: 18,
    nineteen: 19,
};

const TENS: Readonly<Record<string, number>> = {
    twenty: 20,
    thirty: 30,
    forty: 40,
    fifty: 50,
    sixty: 60,
    seventy: 70,
    eighty: 80,
    ninety: 90,
};

const UNIT_WORDS = 'one|two|three|four|five|six|seven|eight|nine';
const TEEN_WORDS = 'ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen';
const TENS_WORDS = 'twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety';

const NUMBER_PHRASE_SOURCE = `(?:one\\s+hundred|(?:${TENS_WORDS})(?:[\\s-](?:${UNIT_WORDS}))?|${TEEN_WORDS}|${UNIT_WORDS}|zero)`;
const LEVEL_UNIT_SOURCE = '(?<unit>percentage\\s+points?|per[\\s-]?cent|pct|%|decibels?|d\\s?b)';

const WORDED_LEVEL_FIGURE_PATTERN = new RegExp(
    `(?<![\\p{L}\\p{N}])(?<sign>minus\\s+)?(?<words>${NUMBER_PHRASE_SOURCE})\\s*${LEVEL_UNIT_SOURCE}(?![\\p{L}\\p{N}])`,
    'giu'
);

const CAUSE_CLAUSE_PATTERN = /\b(?:because|since)\b[^,;.\n]*/giu;

const BETWEEN_RANGE_PREFIX_PATTERN = new RegExp(
    `\\bbetween\\s+(?:${NUMBER_PHRASE_SOURCE}|\\d+(?:\\.\\d+)?)\\s+and\\s+$`,
    'iu'
);

function parseWordedNumber(words: string): number | null {
    const normalized = words
        .toLowerCase()
        .replaceAll(/[\s-]+/gu, ' ')
        .trim();
    if (normalized === 'one hundred') {
        return 100;
    }
    const direct = UNITS[normalized] ?? TENS[normalized];
    if (direct !== undefined) {
        return direct;
    }
    const parts = normalized.split(' ');
    if (parts.length !== 2) {
        return null;
    }
    const tensValue = TENS[parts[0] ?? ''];
    const unitValue = UNITS[parts[1] ?? ''];
    if (tensValue === undefined || unitValue === undefined || unitValue === 0 || unitValue > 9) {
        return null;
    }
    return tensValue + unitValue;
}

function isInsideRanges(index: number, ranges: readonly { start: number; end: number }[]): boolean {
    return ranges.some((range) => index >= range.start && index < range.end);
}

function formatReplacement(sign: string | undefined, value: number, unit: string): string {
    const signed = sign === undefined ? `${value}` : `-${value}`;
    const isDecibel = /^(?:decibels?|d\s?b)$/iu.test(unit);
    return isDecibel ? `${signed} dB` : `${signed}%`;
}

function formatWordedLevelMatch(
    match: RegExpExecArray,
    maskedText: string,
    causeRanges: readonly { start: number; end: number }[]
): string | null {
    const offset = match.index;
    const words = match.groups?.words;
    const unit = match.groups?.unit;
    if (words === undefined || unit === undefined || isInsideRanges(offset, causeRanges)) {
        return null;
    }
    if (BETWEEN_RANGE_PREFIX_PATTERN.test(maskedText.slice(0, offset))) {
        return null;
    }
    const value = parseWordedNumber(words);
    if (value === null) {
        return null;
    }
    const compact = formatReplacement(match.groups?.sign, value, unit);
    const spanLength = match[0].length;
    if (compact.length > spanLength) {
        return null;
    }
    return compact.padEnd(spanLength, ' ');
}

/**
 * Replaces plain worded level figures (`zero`..`ninety nine`, `one hundred`, optional `minus`,
 * paired with percent or decibel units) with digits, space-padded to preserve exact string length
 * so reference spans and continuation offsets stay aligned with the original prompt.
 *
 * Bare numbers without a level unit ("raise Vocals to zero"), figures inside `because`/`since`
 * cause clauses ("because it is five dB too loud"), and worded bounds closing a `between X and Y`
 * range ("between fifty and sixty percent") are left untouched.
 */
export function replaceWordedLevelFigures(maskedText: string): string {
    const causeRanges = Array.from(maskedText.matchAll(CAUSE_CLAUSE_PATTERN), (match) => ({
        start: match.index,
        end: match.index + match[0].length,
    }));

    const characters = maskedText.split('');
    for (const match of maskedText.matchAll(WORDED_LEVEL_FIGURE_PATTERN)) {
        const padded = formatWordedLevelMatch(match, maskedText, causeRanges);
        if (padded === null) {
            continue;
        }
        for (let i = 0; i < padded.length; i += 1) {
            characters[match.index + i] = padded[i] ?? ' ';
        }
    }
    return characters.join('');
}
