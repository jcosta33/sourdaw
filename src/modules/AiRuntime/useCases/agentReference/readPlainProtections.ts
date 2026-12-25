import { getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../models/ProjectContext';

import { courtesyWords } from './clipProtectionReading';
import { isExplicitCommandClause } from './groundingStrategies/isExplicitCommandClause';
import { protectionAccumulator, type Accumulator } from './protectionAccumulator';
import { INTENSIFIER_WORDS, PROTECTION_VERB, protectionSlots, type Range } from './readProtectionSlots';
import { type NamedRange } from './readSlotReferences';
import { refinementProtectionForms } from './refinementProtectionForms';

/** A protection verb where it opens a clause, with only courtesy words between. */
const CLAUSE_OPENING = String.raw`(?<=(?:^|[.!?;:,\n([{—&]|(?<=\s)[-–]|(?<![\p{L}\p{N}'’-])(?:and|but|then|so|plus|while|whilst))\s*(?:${courtesyWords}(?![\p{L}\p{N}'])\s*)*)`;
/** `protect` or `preserve` opening a clause, needing no closing word. */
const PLAIN_PROTECTION = new RegExp(String.raw`${CLAUSE_OPENING}(?:protect|protecting|preserve|preserving)\s+`, 'giu');
/** `maintain` or `hold` opening a clause, requiring a closing word after its track names. */
const CLOSED_PROTECTION = new RegExp(String.raw`${CLAUSE_OPENING}(?:maintain|maintaining|hold|holding)\s+`, 'giu');
/** The closing words `maintain` or `hold` accept; excludes `be`, `alone`, and `should not change`. */
const CLOSED_PROTECTION_CLOSER = new RegExp(
    String.raw`^\s+(?:${INTENSIFIER_WORDS}\s+)?(?:intact|as\s+they\s+are|${refinementProtectionForms.closingPhrase}|${refinementProtectionForms.heldStatePhrase})\b`,
    'iu'
);
const DETERMINER = /^(?:the|my|our|your)\s+/iu;
const REQUEST_OR_SENTENCE_END = /^\s*(?:$|[;\n]|[.!?](?=\s|$))/u;
/** `while` and `whilst` end the list whatever follows them. */
const WHILE_CLAUSE = /^\s*,?\s*\b(?:while|whilst)\b/iu;
const NAME_JOINER = /^(?:\s*,\s*(?:and\s+)?|\s+and\s+)/iu;
const INSTRUCTION_JOINER = new RegExp(
    String.raw`^(?:\s*,\s*|\s+(?=(?:and|but|then)\b))(?:(?:and|but|then|${courtesyWords})\b[\s,]*)*`,
    'iu'
);
/** Another protection is an instruction of its own. */
const PROTECTION_START = new RegExp(
    String.raw`^(?:${PROTECTION_VERB}|protect|protecting|maintain|maintaining|hold|holding|do\s+not|don['’]?t|never)\b`,
    'iu'
);

type ProtectionPattern = { pattern: RegExp; requiresCloser: boolean };
const PROTECTION_PATTERNS: readonly ProtectionPattern[] = [
    { pattern: PLAIN_PROTECTION, requiresCloser: false },
    { pattern: CLOSED_PROTECTION, requiresCloser: true },
];

type NameSource = { masked: string; references: readonly NamedRange[]; trackIds: ReadonlySet<string> };

function opensInstruction(text: string): boolean {
    return (
        PROTECTION_START.test(text) ||
        protectionSlots.statesAction(text) ||
        isExplicitCommandClause(text, getExecutableAppActionGroundingCatalog())
    );
}

/** Whether the list of names stops at `end`, with nothing after the last name but the next instruction. */
function endsAt(masked: string, end: number): boolean {
    const rest = masked.slice(end);
    if (REQUEST_OR_SENTENCE_END.test(rest) || WHILE_CLAUSE.test(rest)) {
        return true;
    }
    const joiner = INSTRUCTION_JOINER.exec(rest);
    return joiner !== null && opensInstruction(rest.slice(joiner[0].length));
}

/** The whole track name that starts at `start`, past a determiner. */
function readTrackName(source: NameSource, start: number): NamedRange | undefined {
    const nameStart = start + (DETERMINER.exec(source.masked.slice(start))?.[0].length ?? 0);
    const reference = source.references.find((candidate) => candidate.start === nameStart);
    if (reference === undefined || ![...reference.denotes].every((id) => source.trackIds.has(id))) {
        return undefined;
    }
    return reference;
}

/** The track names listed from `start`. */
function readTrackNames(source: NameSource, start: number): NamedRange[] {
    const names: NamedRange[] = [];
    let name = readTrackName(source, start);
    while (name !== undefined) {
        names.push(name);
        const joiner = NAME_JOINER.exec(source.masked.slice(name.end));
        name = joiner === null ? undefined : readTrackName(source, name.end + joiner[0].length);
    }
    return names;
}

function protectWholeByName(names: readonly NamedRange[]): Accumulator {
    const found = protectionAccumulator.createAccumulator();
    for (const trackId of names.flatMap((name) => [...name.denotes])) {
        found.wholeTrackIds.add(trackId);
        found.namedTrackIds.add(trackId);
    }
    return found;
}

function readClauseEnd(masked: string, nameEnd: number, requiresCloser: boolean): number | undefined {
    if (!requiresCloser) {
        return nameEnd;
    }
    const closer = CLOSED_PROTECTION_CLOSER.exec(masked.slice(nameEnd));
    return closer === null ? undefined : nameEnd + closer[0].length;
}

/**
 * The protections `protect`, `protecting`, `preserve` and `preserving` state without a closing word, and the ones
 * `maintain`, `maintaining`, `hold` and `holding` state with a closing word (`intact`, `as they are`, or a refinement
 * state or held-state closer, with an optional intensifier): the verb opens a clause and nothing but whole track names,
 * joined by commas or `and`, follows it, up to the end of the request or the sentence, `while` or `whilst`, or the next
 * instruction or protection. Those tracks are protected whole, by name. Any other wording adds nothing and refuses
 * nothing here, so this only ever adds a protection.
 */
export function readPlainProtections(input: {
    masked: string;
    references: readonly NamedRange[];
    context: ProjectContext;
    requireUniqueTrackOwners: boolean | undefined;
}): { readings: Accumulator[]; resolvedTrackClauses: Range[] } {
    const { masked, references, context, requireUniqueTrackOwners } = input;
    const source = { masked, references, trackIds: new Set(context.tracks.map((track) => track.id)) };
    const readings: Accumulator[] = [];
    const resolvedTrackClauses: Range[] = [];
    for (const { pattern, requiresCloser } of PROTECTION_PATTERNS) {
        for (const verb of masked.matchAll(pattern)) {
            const names = readTrackNames(source, verb.index + verb[0].length);
            const last = names.at(-1);
            if (last === undefined) {
                continue;
            }
            const clauseEnd = readClauseEnd(masked, last.end, requiresCloser);
            if (clauseEnd === undefined || !endsAt(masked, clauseEnd)) {
                continue;
            }
            readings.push(protectWholeByName(names));
            if (!requireUniqueTrackOwners || names.every((name) => name.denotes.size === 1)) {
                resolvedTrackClauses.push({ start: verb.index, end: clauseEnd });
            }
        }
    }
    return { readings, resolvedTrackClauses };
}
