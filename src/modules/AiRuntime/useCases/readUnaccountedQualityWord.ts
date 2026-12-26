import { getMixRecipeCatalog } from '#/modules/Arrangement/useCases';
import { getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type PerceptualConstraintReading } from '../models/PerceptualConstraint';
import { type ProjectContext } from '../models/ProjectContext';
import { escapeRegExp } from '../transformers/escapeRegExp';
import { scanPromptQuotedText } from '../transformers/promptParser/promptQuotedText';

import { maskProjectObjectNames } from './maskProjectObjectNames';
import { maskTrackReferences } from './maskTrackReferences';
import { readComparedQualityWords } from './readComparedQualityWords';
import { readFirstPerceptualTerm } from './readFirstPerceptualTerm';

type MixRecipeCatalog = ReturnType<typeof getMixRecipeCatalog>;

// A slash joins clauses only with space around it, so a registered phrase such as "punch in/out" stays whole.
const CLAUSE_SEPARATOR = /[.;,!?\n&:()—–]|\s\/\s|\b(?:and|then|but|so|while|with|or|plus)\b/u;
// A clause with no letter holds no word, so a sample list or a run of figures is never rescanned clause by clause.
const HAS_LETTER = /\p{L}/u;
const DECIBEL_UNIT = String.raw`(?:db|lufs|lkfs|dbfs|dbtp)`;
// A frequency states no amount of any quality, so it never accounts for the word beside it.
const UNIT = String.raw`(?:${DECIBEL_UNIT}|%|ms|s)`;
const FIGURE = String.raw`-?\d+(?:\.\d+)?`;
const NOT_FREQUENCY = String.raw`(?!\s*k?hz\b)`;
// "volume" and "level" name a fader control, so outside a comparison they state no quality.
const CONTROL_NOUN = /\b(?:volume|level)\b/giu;
const LOUDNESS_NOUN = /\bloudness\b/giu;
const DECIBEL_FIGURE = new RegExp(String.raw`${FIGURE}\s*${DECIBEL_UNIT}\b`, 'iu');
const COMPARISON = /\bthan\b/iu;
const DETERMINER = String.raw`(?:(?:the|a|an|this|that|my)\s+)?`;
/** A figure qualifies a quality only in its own phrase: "3 dB louder", "louder by 3 dB", "gain-level to -6". */
const FIGURE_QUALIFIERS = [
    new RegExp(String.raw`${FIGURE}\s*${UNIT}\b\s+\p{L}+`, 'giu'),
    new RegExp(String.raw`(?<!\p{L})\p{L}+\s+by\s+${FIGURE}${NOT_FREQUENCY}(?:\s*${UNIT}\b)?(?![\d.]*\w)`, 'giu'),
    new RegExp(String.raw`(?<!\S)\S+\s+(?:to|at)\s+${FIGURE}${NOT_FREQUENCY}(?:\s*${UNIT}\b)?(?![\d.]*\w)`, 'giu'),
];
// Verb forms of the quality words the catalog states as adjectives and nouns ("brighter", "tighter", "width").
const QUALITY_VERB =
    /(?<![\p{L}\p{N}])(?:brighten|darken|widen|narrow|soften|sharpen|thicken|loosen)(?:s|ed|ing)?(?![\p{L}\p{N}])/iu;
const COMMAND_CARRIER = String.raw`^\s*(?:please\s+)?(?:(?:can|could|would)\s+you\s+(?:please\s+)?)?(?:please\s+)?(?:(?:don['’]?t|do\s+not|never)\s+)?`;

function blank(text: string, start: number, end: number): string {
    return text.slice(0, start) + ' '.repeat(end - start) + text.slice(end);
}

/**
 * A figure accounts only for the word it directly qualifies ("3 dB louder", "louder by 3 dB"). A comparison
 * ("louder than Bass") states a quality against a target, which no figure accounts for.
 */
function blankFigureQualifiers(clause: string): string {
    if (COMPARISON.test(clause)) {
        return clause;
    }
    const qualified = FIGURE_QUALIFIERS.reduce(
        (text, pattern) => text.replaceAll(pattern, (span) => ' '.repeat(span.length)),
        clause
    );
    const withoutControls = qualified.replaceAll(CONTROL_NOUN, (span) => ' '.repeat(span.length));
    return blankLoudnessNounOfDecibelFigure(clause, withoutControls);
}

// A decibel figure states an amount of the loudness control ("loudness down 3 dB"), so the noun is not a claim.
function blankLoudnessNounOfDecibelFigure(clause: string, stated: string): string {
    return DECIBEL_FIGURE.test(clause) ? stated.replaceAll(LOUDNESS_NOUN, (span) => ' '.repeat(span.length)) : stated;
}

/** A clause already captured as a structured perceptual constraint becomes a constraint goal, not a literal claim. */
function blankConstraintClauses(
    masked: string,
    prompt: string,
    perceptualConstraints: PerceptualConstraintReading | undefined
): string {
    if (perceptualConstraints === undefined) {
        return masked;
    }
    return [...perceptualConstraints.constraints, ...perceptualConstraints.unsupported].reduce((text, { clause }) => {
        const start = prompt.indexOf(clause);
        return start < 0 ? text : blank(text, start, start + clause.length);
    }, masked);
}

/**
 * A registered command phrase that opens a clause ("set punch in", "glue the clips") names the command, not a
 * quality: "punch" and "glue" are descriptor words only where no command phrase is opening the clause.
 */
function blankCommandPhrase(clause: string, phrases: readonly string[]): string {
    for (const phrase of phrases) {
        const body = phrase
            .split(/\s+/u)
            .map(escapeRegExp)
            .join(String.raw`\s+${DETERMINER}`);
        // A phrase followed by "than" opens a comparison ("quieter than Kick"), which is a quality, not a command.
        const match = new RegExp(`${COMMAND_CARRIER}(${body})(?![\\p{L}\\p{N}])(?!\\s+than\\b)`, 'iu').exec(clause);
        const span = match?.[1];
        if (match !== null && span !== undefined) {
            const start = match.index + match[0].length - span.length;
            return blank(clause, start, start + span.length);
        }
    }
    return clause;
}

// "punch in/out" and "punch mode" name the transport's punch recording. The registry spells only some forms
// ("set punch in", "enable punch mode"), so "Punch in at beat 20" or "Turn punch in on" would otherwise reach the
// dynamics word "punch". Bare "punch" ("more punch in the chorus") is not a transport term and stays a quality.
const PUNCH_POINT = String.raw`punch[\s-]+(?:in|out)(?:\s*/\s*(?:in|out))?`;
const PUNCH_TRANSPORT_TERMS = [
    new RegExp(String.raw`\b(?:enable|disable|turn|set|move|toggle)\s+${DETERMINER}${PUNCH_POINT}\b`, 'giu'),
    new RegExp(String.raw`\b${PUNCH_POINT}(?=\s+(?:at|on|off|point|region|range)\b)`, 'giu'),
    /\bpunch[\s-]+(?:mode|recording)\b/giu,
];

function blankPunchTransportTerms(clause: string): string {
    return PUNCH_TRANSPORT_TERMS.reduce(
        (text, pattern) => text.replaceAll(pattern, (span) => ' '.repeat(span.length)),
        clause
    );
}

function joinWords(words: readonly string[]): string {
    return words.map(escapeRegExp).join(String.raw`[\s-]+`);
}

// A comparative or "more/less" term asks for a change, so "a brighter recipe" stays the request's own claim; the
// remaining terms only name the character a recipe has.
function readNamingTerms(terms: readonly string[]): string[][] {
    return terms
        .filter((term) => !/^(?:more|less)\s/iu.test(term) && !/^\p{L}+er$/iu.test(term))
        .map((term) => term.split(/[\s-]+/u));
}

// A published recipe id ("drums-tight-transient") and the descriptor words of one with its role removed ("the tight
// transient recipe") pick a catalog entry, so a descriptor inside either is the recipe's name, not a quality the
// request claims. Any other word before "recipe" ("a brighter recipe") is the request's own.
function buildRecipeNamePattern(
    recipes: MixRecipeCatalog['recipes'],
    descriptorTerms: MixRecipeCatalog['descriptorTerms']
): RegExp | null {
    const recipeSuffix = String.raw`(?=\s+recipes?(?![\p{L}\p{N}]))`;
    const alternatives = recipes.flatMap((recipe) => {
        const fullId = String.raw`${escapeRegExp(recipe.id)}(?![\p{L}\p{N}-])`;
        const aliases =
            recipe.descriptor === null ? [] : readNamingTerms(descriptorTerms[recipe.descriptor]).map(joinWords);
        const role = recipe.roles.find((candidate) => recipe.id.startsWith(`${candidate}-`));
        if (role === undefined) {
            return [fullId, ...aliases.map((alias) => alias + recipeSuffix)];
        }
        const idWords = joinWords(recipe.id.slice(role.length + 1).split('-'));
        return [fullId, ...[idWords, ...aliases].map((words) => words + recipeSuffix)];
    });
    if (alternatives.length === 0) {
        return null;
    }
    const longestFirst = [...new Set(alternatives)].toSorted((left, right) => right.length - left.length);
    return new RegExp(String.raw`(?<![\p{L}\p{N}-])(?:${longestFirst.join('|')})`, 'giu');
}

function blankRecipeReferences(text: string, pattern: RegExp | null): string {
    return pattern === null ? text : text.replaceAll(pattern, (span) => ' '.repeat(span.length));
}

const SUPPLIED_NAME = new RegExp(String.raw`(?:\b(?:named|called)|${COMMAND_CARRIER}rename\b.*?\bto)\s+(.+)$`, 'iu');

// A name the request gives for a new or renamed item ("named Dark Room", "rename Drums to Bright Keys") is a label,
// not a claim about sound, but unlike an existing project name it cannot be looked up to mask.
function blankSuppliedName(clause: string): string {
    const match = SUPPLIED_NAME.exec(clause);
    const name = match?.[1];
    if (match === null || name === undefined) {
        return clause;
    }
    return blank(clause, match.index + match[0].length - name.length, clause.length);
}

/**
 * The first quality word a request states that no figure of its own accounts for, or null when it states
 * none. A track name, the name of another object the project or its catalog holds, a device parameter
 * beside the device that has it, or a quotation never counts, a clause the constraint reader consumed is a constraint
 * goal elsewhere, a registered command phrase opening a clause names a command, and "3 dB louder" is a
 * stated amount, not a perceptual claim. A figure accounts only for the word it qualifies, never a
 * neighbouring clause's quality.
 */
export function readUnaccountedQualityWord(
    prompt: string,
    context: ProjectContext,
    perceptualConstraints?: PerceptualConstraintReading
): string | null {
    const catalog = getMixRecipeCatalog();
    const phrases = getExecutableAppActionGroundingCatalog()
        .flatMap((entry) => entry.intentPhrases)
        .toSorted((left, right) => right.length - left.length);
    // An unclosed apostrophe leaves the quoting unknown, so then every word is the request's own.
    const tracked = scanPromptQuotedText(prompt).complete ? maskTrackReferences(prompt, context, ' ') : prompt;
    const named = maskProjectObjectNames(tracked, context, CLAUSE_SEPARATOR);
    const masked = blankRecipeReferences(
        blankConstraintClauses(named, prompt, perceptualConstraints),
        buildRecipeNamePattern(catalog.recipes, catalog.descriptorTerms)
    );
    for (const clause of new Set(masked.split(CLAUSE_SEPARATOR))) {
        if (!HAS_LETTER.test(clause)) {
            continue;
        }
        const stated = blankCommandPhrase(
            blankPunchTransportTerms(blankFigureQualifiers(blankSuppliedName(clause))),
            phrases
        );
        const term = readFirstPerceptualTerm(stated, context, catalog);
        if (term !== null) {
            return term.term;
        }
        const [word] = readComparedQualityWords(stated, context).values();
        if (word !== undefined) {
            return word;
        }
        const verb = QUALITY_VERB.exec(stated);
        if (verb !== null) {
            return verb[0];
        }
    }
    return null;
}
