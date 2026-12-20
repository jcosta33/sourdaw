import { ONCE_AS_COUNT } from './readRepetitionPhrases';
import { TIME_UNIT_WORDS } from './readWordedTimePhrases';
import { type TimePhraseSpan } from './requestTimePhrase';
import { ENDS_AFTER_TIME_PREPOSITION } from './timePositionPrepositions';

type FigureSpan = { start: number; end: number };

/**
 * Every shape a figure or number word is written in, most specific first. Whatever the time-phrase readers leave
 * unread is read through this table, so a shape missing here is a figure the guard lets pass. The text is read in
 * its compatibility form, so a fullwidth, superscript or mathematical digit is a digit and a vulgar fraction a
 * ratio ("⅓" reads as "1⁄3"); a digit is any decimal digit of any script (`\p{Nd}`). A figure is a whole word, so
 * a digit inside one ("MP3", "Reverb2", "4x4") is none, while a unit written against its figure ("bar3", "3bars")
 * still states a time.
 *
 * A word that also does ordinary work in a request ("one", "first", and the ordinals past twelfth) is a figure
 * only where a time preposition stands directly before it (`afterTimePreposition`): "at one", "from the first",
 * "until the thirteenth", never "mute track one" or "the first track".
 */
type UnreadFigureShape = { shape: string; pattern: RegExp; afterTimePreposition?: true };

export const UNREAD_FIGURE_SHAPES: readonly UnreadFigureShape[] = [
    { shape: 'clock', pattern: /\p{Nd}+(?::\p{Nd}+)+(?:\.\p{Nd}+)?/u },
    { shape: 'position', pattern: /\p{Nd}+(?:\.\p{Nd}+){2,}/u },
    { shape: 'ratio', pattern: /\p{Nd}+\s*[/⁄]\s*\p{Nd}+/u },
    { shape: 'ordinal', pattern: /\p{Nd}+(?:st|nd|rd|th)/u },
    { shape: 'unit-figure', pattern: new RegExp(String.raw`(?:${TIME_UNIT_WORDS})\p{Nd}+`, 'u') },
    { shape: 'figure', pattern: /\p{Nd}+(?:[.,]\p{Nd}+)?\p{L}*/u },
    { shape: 'ordinal-word', pattern: /second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth/u },
    {
        shape: 'ordinal-word',
        pattern:
            /first|thirteenth|fourteenth|fifteenth|sixteenth|seventeenth|eighteenth|nineteenth|twentieth|thirtieth|fortieth|fiftieth|sixtieth|seventieth|eightieth|ninetieth|hundredth/u,
        afterTimePreposition: true,
    },
    {
        shape: 'number-word',
        pattern: new RegExp(
            String.raw`zero|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|dozen|${ONCE_AS_COUNT}|twice|thrice`,
            'u'
        ),
    },
    { shape: 'number-word', pattern: /one/u, afterTimePreposition: true },
    { shape: 'fraction-word', pattern: /halves|half|quarters?|thirds|eighths|sixteenths?|triplets?/u },
];

/** Every figure and number word stands as a whole word. */
const WHOLE_WORD = { before: '(?<![\\p{L}\\p{N}])', after: '(?![\\p{L}\\p{N}])' } as const;

/** What joins two figures into one range: "12 to 16", "1:30 - 2:00". */
const RANGE_JOIN = /^\s*(?:to|through|thru|until|till|-|–)\s*$/iu;

/** What opens a range at one end or counts back from an end: "through 16", "until 20", "the last 4". */
const RANGE_LEAD = /(?:\b(?:through|thru|until|till|up\s+to)|\b(?:the\s+)?(?:last|first|next))\s+$/iu;

const SHAPE_SCANNERS = UNREAD_FIGURE_SHAPES.map(({ pattern, afterTimePreposition }) => ({
    afterTimePreposition: afterTimePreposition === true,
    scanner: new RegExp(`${WHOLE_WORD.before}(?:${pattern.source})${WHOLE_WORD.after}`, 'giu'),
}));

function overlapsAny(spans: readonly FigureSpan[], start: number, end: number): boolean {
    return spans.some((span) => start < span.end && span.start < end);
}

/** Each figure and number word in the text, read by the first shape that reads it. */
function readFigures(text: string): FigureSpan[] {
    const figures: FigureSpan[] = [];
    for (const { afterTimePreposition, scanner } of SHAPE_SCANNERS) {
        for (const match of text.matchAll(scanner)) {
            const end = match.index + match[0].length;
            if (afterTimePreposition && !ENDS_AFTER_TIME_PREPOSITION.test(text.slice(0, match.index))) {
                continue;
            }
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
