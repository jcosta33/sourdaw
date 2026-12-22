import { type CancellationCue } from './cancellationCue';

const NEGATED_MAKE_IT = /\bmake\s+it$/u;
const ASKING_OPENER = /\bwhy\s+$/u;
const CLAUSE_END = /[.!?,;:()[\]…\n—–/]|\s-+\s/u;
const SEGMENT_END = /[.!?,;:()[\]…\n—–/]|\s-+\s|\b(?:and|but|then)\b/u;
const NEGATION = /\b(?:do not|don['’]t|don t|dont|never|not|without)\b/u;
const DESCRIPTION = /\b(?:is|are|was|were|sounds|feels|it['’]s)\b/u;
const WORD = /[\p{L}\p{N}□]+(?:[-'’][\p{L}\p{N}□]+)*/gu;

function words(text: string): string[] {
    return text.match(WORD) ?? [];
}

function wordSet(list: string): ReadonlySet<string> {
    return new Set(list.split(' '));
}

/** After "make it", these leave the clause with no complement, whatever follows them. */
const BARE_WORDS = wordSet(
    'please pls plz thanks thank cheers ok okay sorry kindly and or nor but because cause since as if unless ' +
        'until till when while whilst though although however either neither instead after before for with ' +
        'without at on in by from to into onto of via over under during through throughout like then now yet ' +
        'again today tonight tomorrow later soon anytime happen here there'
);
/** These lean on what follows: a degree before a complement, and nothing at the end of a clause. */
const LEANING_WORDS = wordSet('so just too that this ever still all actually right any more anymore way much');
/** A complement narrowed by one of these asks for less of a change, never for the change to be dropped. */
const DEGREE_WORDS = wordSet(
    'too so overly excessively that this very much really super extremely insanely way completely totally all ' +
        'just only than'
);
const NEUTRAL_WORDS = wordSet(
    'any more anymore a an the bit little at all even ever actually sound feel be get again it'
);
const FILLER_WORDS = wordSet(
    'please pls thanks thank you and but or also ok okay hey hi just though either then now yet actually so no ' +
        'oh yes well sorry kindly can could would will i want need to'
);
const HOLDING_WORDS = wordSet('keep leave preserve avoid protect hold');

function leavesClauseBare([head, ...rest]: readonly string[]): boolean {
    if (head === undefined || BARE_WORDS.has(head)) {
        return true;
    }
    if (head === 'any' && rest[0] === 'longer') {
        return leavesClauseBare(rest.slice(1));
    }
    return LEANING_WORDS.has(head) && leavesClauseBare(rest);
}

/** The words that complete "make it", or null when the clause is left bare. */
function readComplement(tail: string): string[] | null {
    const clause = words(tail.split(CLAUSE_END)[0] ?? '');
    if (leavesClauseBare(clause)) {
        return null;
    }
    const end = clause.findIndex((word) => BARE_WORDS.has(word));
    if (end === -1) {
        return clause;
    }
    const listed = clause.slice(end + 1).filter((word) => !NEUTRAL_WORDS.has(word));
    const joinsOneMore = ['and', 'or', 'nor'].includes(clause[end] ?? '') && listed.length === 1;
    return [...clause.slice(0, end), ...(joinsOneMore ? listed : [])];
}

/** "warmer" and "warm" name one quality. */
function stemQuality(word: string): string {
    let stem = word.replace(/(?:ier|iest)$/u, 'y');
    if (stem.length > 4) {
        stem = stem.replace(/(?:er|est)$/u, '');
    }
    return stem.replace(/e$/u, '').replace(/([^aeiouy])\1$/u, '$1');
}

/** The qualities the words name, keeping "less harsh" apart from "harsh". */
function readQualities(list: readonly string[]): string[] {
    const qualities: string[] = [];
    let reduced = false;
    for (const word of list) {
        if (word === 'less') {
            reduced = true;
        } else if (!NEUTRAL_WORDS.has(word)) {
            qualities.push(`${reduced ? 'less ' : ''}${stemQuality(word)}`);
        }
    }
    return qualities;
}

/** What the request says before any negation in each of its segments. */
function readStatedSegments(text: string): string[] {
    return text.split(SEGMENT_END).map((segment) => segment.split(NEGATION)[0] ?? '');
}

function readAskedQualities(text: string): ReadonlySet<string> {
    const asked = readStatedSegments(text)
        .filter((segment) => !DESCRIPTION.test(segment))
        .flatMap((segment) => {
            const list = words(segment);
            const wanted = list.filter((word, index) => !DEGREE_WORDS.has(list[index - 1] ?? ''));
            return readQualities(wanted);
        });
    return new Set(asked);
}

function asksForAChange(text: string): boolean {
    return readStatedSegments(text).some((segment) => {
        const head = words(segment).find((word) => !FILLER_WORDS.has(word));
        return head !== undefined && !HOLDING_WORDS.has(head);
    });
}

function readMakeItComplement(text: string, cue: CancellationCue): string[] | null {
    if (!NEGATED_MAKE_IT.test(cue.text) || ASKING_OPENER.test(text.slice(0, cue.index))) {
        return null;
    }
    return readComplement(text.slice(cue.index + cue.text.length));
}

/**
 * Reads the request's negated "make it" phrases among its cancellation phrases. One with a complement
 * ("don't make it louder") is a limit beside the request, unless the request asks for no change at all
 * or the complement only takes back the quality it asked for. `text` is lowercased.
 */
export function readNegatedMakeIt(text: string, phrases: readonly CancellationCue[]) {
    const asksChange = asksForAChange(text);
    const asked = readAskedQualities(text);
    const complements = phrases.flatMap((cue) => {
        const complement = readMakeItComplement(text, cue);
        return complement === null ? [] : [{ index: cue.index, complement }];
    });
    const limits = complements.filter(({ complement }) => {
        const qualities = readQualities(complement);
        const takesBack =
            !complement.some((word) => DEGREE_WORDS.has(word)) &&
            qualities.length > 0 &&
            qualities.every((quality) => asked.has(quality));
        return asksChange && !takesBack;
    });
    const refused = new Set(
        complements
            .filter(({ complement }) => !complement.some((word) => DEGREE_WORDS.has(word)))
            .flatMap(({ complement }) => readQualities(complement))
    );
    return {
        limitIndexes: new Set(limits.map((limit) => limit.index)),
        complementIndexes: new Set(complements.map(({ index }) => index)),
        asksOnlyForLimits: complements.length > 0 && !asksChange,
        refusesQuality: (quality: string): boolean => refused.has(stemQuality(quality)),
    };
}
