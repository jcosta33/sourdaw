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

const DIGIT_WORDS = 'zero|one|two|three|four|five|six|seven|eight|nine';
const UNIT_WORDS = 'one|two|three|four|five|six|seven|eight|nine';
const TEEN_WORDS = 'ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen';
const TENS_WORDS = 'twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety';

const TENS_OR_TEEN_OR_UNIT_SOURCE = `(?:(?:${TENS_WORDS})(?:[\\s-](?:${UNIT_WORDS}))?|${TEEN_WORDS}|${UNIT_WORDS})`;
const INT_PHRASE_SOURCE = `(?:one\\s+hundred(?:\\s+and\\s+${TENS_OR_TEEN_OR_UNIT_SOURCE})?|${TENS_OR_TEEN_OR_UNIT_SOURCE}|zero)`;
const NUMBER_PHRASE_SOURCE = `(?:${INT_PHRASE_SOURCE}(?:\\s+point\\s+(?:${DIGIT_WORDS})(?:\\s+(?:${DIGIT_WORDS}))*)?)`;
const UNIT_BODY_SOURCE = '(?:percentage\\s+points?|per[\\s-]?cent|pct|%|decibels?|d\\s?b)';

const WORDED_LEVEL_FIGURE_PATTERN = new RegExp(
    `(?<![\\p{L}\\p{N}])(?<sign>minus\\s+)?(?<words>${NUMBER_PHRASE_SOURCE})\\s*(?<unit>${UNIT_BODY_SOURCE})(?![\\p{L}\\p{N}])`,
    'giu'
);

const CAUSE_CLAUSE_PATTERN = /\b(?:because|since)\b[^,;.\n]*/giu;

const BETWEEN_RANGE_PATTERN = new RegExp(
    `\\bbetween\\s+(?:${NUMBER_PHRASE_SOURCE}|\\d+(?:\\.\\d+)?)(?:\\s*${UNIT_BODY_SOURCE})?\\s+and\\s+(?:${NUMBER_PHRASE_SOURCE}|\\d+(?:\\.\\d+)?)(?:\\s*${UNIT_BODY_SOURCE})?`,
    'giu'
);

const UNSUPPORTED_PREFIX_PATTERN = /\b(?:point|hundred\s+and)\s+$/iu;

function parseTensAndUnit(normalized: string): number | null {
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

function parseWordedInteger(words: string): number | null {
    const normalized = words
        .toLowerCase()
        .replaceAll(/[\s-]+/gu, ' ')
        .trim();
    if (normalized === 'one hundred') {
        return 100;
    }
    if (normalized.startsWith('one hundred and ')) {
        const remainder = parseWordedInteger(normalized.slice('one hundred and '.length));
        return remainder === null ? null : 100 + remainder;
    }
    return UNITS[normalized] ?? TENS[normalized] ?? parseTensAndUnit(normalized);
}

function parseWordedNumber(words: string): string | null {
    const normalized = words
        .toLowerCase()
        .replaceAll(/[\s-]+/gu, ' ')
        .trim();
    const pointSplit = normalized.split(' point ');
    if (pointSplit.length === 1) {
        const integer = parseWordedInteger(pointSplit[0] ?? '');
        return integer === null ? null : `${integer}`;
    }
    if (pointSplit.length !== 2) {
        return null;
    }
    const integer = parseWordedInteger(pointSplit[0] ?? '');
    const fractionTokens = (pointSplit[1] ?? '').split(' ');
    const digits = fractionTokens.map((token) => UNITS[token]);
    if (integer === null || digits.some((digit) => digit === undefined || digit > 9)) {
        return null;
    }
    return `${integer}.${digits.join('')}`;
}

function collectRanges(text: string, pattern: RegExp): Array<{ start: number; end: number }> {
    return Array.from(text.matchAll(pattern), (match) => ({
        start: match.index,
        end: match.index + match[0].length,
    }));
}

function isInsideRanges(index: number, ranges: readonly { start: number; end: number }[]): boolean {
    return ranges.some((range) => index >= range.start && index < range.end);
}

function formatReplacement(sign: string | undefined, value: string, unit: string): string {
    const signed = sign === undefined ? value : `-${value}`;
    const isDecibel = /^(?:decibels?|d\s?b)$/iu.test(unit);
    return isDecibel ? `${signed} dB` : `${signed}%`;
}

function formatWordedLevelMatch(
    match: RegExpExecArray,
    maskedText: string,
    skipRanges: readonly { start: number; end: number }[]
): string | null {
    const offset = match.index;
    const words = match.groups?.words;
    const unit = match.groups?.unit;
    if (words === undefined || unit === undefined || isInsideRanges(offset, skipRanges)) {
        return null;
    }
    if (UNSUPPORTED_PREFIX_PATTERN.test(maskedText.slice(0, offset))) {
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
 * optional decimal `point <digit>+`, paired with percent or decibel units) with digits,
 * space-padded to preserve exact string length so reference spans and continuation offsets stay
 * aligned with the original prompt.
 *
 * Bare numbers without a level unit ("raise Vocals to zero"), figures inside `because`/`since`
 * cause clauses ("because it is five dB too loud"), both bounds of `between X[unit] and Y[unit]`
 * ranges, and partial matches after `point` or `hundred and` are left untouched.
 */
export function replaceWordedLevelFigures(maskedText: string): string {
    const skipRanges = [
        ...collectRanges(maskedText, CAUSE_CLAUSE_PATTERN),
        ...collectRanges(maskedText, BETWEEN_RANGE_PATTERN),
    ];

    const characters = maskedText.split('');
    for (const match of maskedText.matchAll(WORDED_LEVEL_FIGURE_PATTERN)) {
        const padded = formatWordedLevelMatch(match, maskedText, skipRanges);
        if (padded === null) {
            continue;
        }
        for (let i = 0; i < padded.length; i += 1) {
            characters[match.index + i] = padded[i] ?? ' ';
        }
    }
    return characters.join('');
}
