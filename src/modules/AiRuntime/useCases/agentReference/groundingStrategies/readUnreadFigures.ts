import { TIME_UNIT_WORDS } from './readWordedTimePhrases';
import { type TimePhraseSpan } from './requestTimePhrase';

type FigureSpan = { start: number; end: number };

/**
 * Every shape a figure or number word is written in, most specific first. Whatever the time-phrase readers leave
 * unread is read through this table, so a shape missing here is a figure the guard lets pass. The text is read in
 * its compatibility form, so a fullwidth, superscript or mathematical digit is a digit and a vulgar fraction a
 * ratio ("⅓" reads as "1⁄3"); a digit is any decimal digit of any script (`\p{Nd}`). A figure is a whole word, so
 * a digit inside one ("MP3", "Reverb2", "4x4") is none, while a unit written against its figure ("bar3", "3bars")
 * still states a time.
 */
export const UNREAD_FIGURE_SHAPES = [
    { shape: 'clock', pattern: /\p{Nd}+(?::\p{Nd}+)+(?:\.\p{Nd}+)?/u },
    { shape: 'position', pattern: /\p{Nd}+(?:\.\p{Nd}+){2,}/u },
    { shape: 'ratio', pattern: /\p{Nd}+\s*[/⁄]\s*\p{Nd}+/u },
    { shape: 'ordinal', pattern: /\p{Nd}+(?:st|nd|rd|th)/u },
    { shape: 'unit-figure', pattern: new RegExp(String.raw`(?:${TIME_UNIT_WORDS})\p{Nd}+`, 'u') },
    { shape: 'figure', pattern: /\p{Nd}+(?:[.,]\p{Nd}+)?\p{L}*/u },
    { shape: 'ordinal-word', pattern: /second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth/u },
    {
        shape: 'number-word',
        pattern:
            /zero|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|dozen|once|twice|thrice/u,
    },
    { shape: 'fraction-word', pattern: /halves|half|quarters?|thirds|eighths|sixteenths?|triplets?/u },
] as const;

/** Every figure and number word stands as a whole word. */
const WHOLE_WORD = { before: '(?<![\\p{L}\\p{N}])', after: '(?![\\p{L}\\p{N}])' } as const;

/** What joins two figures into one range: "12 to 16", "1:30 - 2:00". */
const RANGE_JOIN = /^\s*(?:to|through|thru|until|till|-|–)\s*$/iu;

/** What opens a range at one end or counts back from an end: "through 16", "until 20", "the last 4". */
const RANGE_LEAD = /(?:\b(?:through|thru|until|till|up\s+to)|\b(?:the\s+)?(?:last|first|next))\s+$/iu;

const SHAPE_SCANNERS = UNREAD_FIGURE_SHAPES.map(
    ({ pattern }) => new RegExp(`${WHOLE_WORD.before}(?:${pattern.source})${WHOLE_WORD.after}`, 'giu')
);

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
