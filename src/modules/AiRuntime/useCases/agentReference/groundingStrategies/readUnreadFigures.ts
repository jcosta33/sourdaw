import { type TimePhraseSpan } from './requestTimePhrase';

type FigureSpan = { start: number; end: number };

/**
 * Every shape a figure or number word is written in, most specific first. Whatever the time-phrase readers leave
 * unread is read through this table, so a shape missing here is a figure the guard lets pass.
 */
export const UNREAD_FIGURE_SHAPES = [
    { shape: 'clock', written: 'digits', pattern: /\d+(?::\d+)+(?:\.\d+)?/u },
    { shape: 'position', written: 'digits', pattern: /\d+(?:\.\d+){2,}/u },
    { shape: 'ratio', written: 'digits', pattern: /\d+\s*\/\s*\d+/u },
    { shape: 'ordinal', written: 'digits', pattern: /\d+(?:st|nd|rd|th)/u },
    { shape: 'figure', written: 'digits', pattern: /\d+(?:[.,]\d+)?\p{L}*/u },
    {
        shape: 'ordinal-word',
        written: 'words',
        pattern: /second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth/u,
    },
    {
        shape: 'number-word',
        written: 'words',
        pattern:
            /zero|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|dozen/u,
    },
    {
        shape: 'fraction-word',
        written: 'words',
        pattern: /halves|half|quarters?|thirds|eighths|sixteenths?|triplets?/u,
    },
] as const;

/** A figure never starts inside another number; a number word stands as a whole word. */
const SHAPE_BOUNDARIES = {
    digits: { before: '(?<!\\p{N})', after: '(?!\\p{N})' },
    words: { before: '(?<![\\p{L}\\p{N}])', after: '(?![\\p{L}\\p{N}])' },
} as const;

/** What joins two figures into one range: "12 to 16", "1:30 - 2:00". */
const RANGE_JOIN = /^\s*(?:to|through|thru|until|till|-|–)\s*$/iu;

/** What opens a range at one end or counts back from an end: "through 16", "until 20", "the last 4". */
const RANGE_LEAD = /(?:\b(?:through|thru|until|till|up\s+to)|\b(?:the\s+)?(?:last|first|next))\s+$/iu;

const SHAPE_SCANNERS = UNREAD_FIGURE_SHAPES.map(({ written, pattern }) => {
    const { before, after } = SHAPE_BOUNDARIES[written];
    return new RegExp(`${before}(?:${pattern.source})${after}`, 'giu');
});

function overlapsAny(spans: readonly FigureSpan[], start: number, end: number): boolean {
    return spans.some((span) => start < span.end && span.start < end);
}

/** Each figure and number word in the text, read by the first shape that reads it. */
function readFigures(text: string): FigureSpan[] {
    const figures: FigureSpan[] = [];
    for (const scanner of SHAPE_SCANNERS) {
        for (const match of text.matchAll(scanner)) {
            const end = match.index + match[0].length;
            if (!overlapsAny(figures, match.index, end)) {
                figures.push({ start: match.index, end });
            }
        }
    }
    return figures.toSorted((left, right) => left.start - right.start);
}

/** Figures a range word joins read as one: "12 to 16". */
function joinRanges(text: string, figures: readonly FigureSpan[]): FigureSpan[] {
    const joined: FigureSpan[] = [];
    for (const figure of figures) {
        const previous = joined.at(-1);
        if (previous !== undefined && RANGE_JOIN.test(text.slice(previous.end, figure.start))) {
            joined[joined.length - 1] = { start: previous.start, end: figure.end };
            continue;
        }
        joined.push(figure);
    }
    return joined;
}

function withRangeLead(text: string, figure: FigureSpan): FigureSpan {
    const lead = RANGE_LEAD.exec(text.slice(0, figure.start));
    return lead === null ? figure : { start: lead.index, end: figure.end };
}

/**
 * Each figure and number word the text states, with the range word that joins or opens it. The text is what the
 * time-phrase readers left unread, so every span is a figure no time phrase consumes.
 */
export function readUnreadFigures(text: string): TimePhraseSpan[] {
    return joinRanges(text, readFigures(text)).map((figure) => ({
        kind: 'unread-figure',
        ...withRangeLead(text, figure),
    }));
}
