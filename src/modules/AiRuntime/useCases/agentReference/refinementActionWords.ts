import { getExecutableAppActionGroundingRules } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../models/ProjectContext';
import { type ProposalGroundingCommand } from '../../models/ProposalGroundingBasis';

import { normalizePromptText } from './groundingStrategies/normalizePromptText';
import { refinementCardCommands } from './refinementCardCommands';

/**
 * Words that may open a clause ahead of its verb. The clause splitter consumes a conjunction between
 * two clauses, so `and`, `but` and `then` open only the refinement's first clause ("and lower it 2 dB").
 */
const CLAUSE_OPENING_WORDS: ReadonlySet<string> = new Set(['and', 'but', 'then', 'please']);
/** The two-word openers that ask for the clause's verb politely ("could you make it 2 dB"). */
const POLITE_OPENING_FIRST_WORDS: ReadonlySet<string> = new Set(['can', 'could', 'would']);
const ARTICLE_WORDS: ReadonlySet<string> = new Set(['the', 'a', 'an']);
/** The verbs a value clause sets its value by. */
const VALUE_VERBS: readonly string[] = ['make', 'set', 'put', 'turn', 'bring', 'move', 'change'];
/**
 * The verbs that move what they act on. Beside a figure and a side ("bring it 10 right", "move it 10 to
 * the right", "bring it right 10") they may say how far a pan moves toward that side rather than where
 * it lands, so such a clause is asked, with or without `to`, whatever action the verb would otherwise
 * read as. `make`, `set`, `put` and `change` name the value it becomes, so their side is where the pan
 * lands. Only a pan reads a side at all.
 */
const MOVING_VERBS: readonly string[] = ['bring', 'turn', 'move', 'shift', 'nudge', 'push'];

/**
 * The closed restriction and replacement words an addition is asked for, in normalized words with
 * object names masked: each may say the addition stands alone or in place of the pending changes.
 */
const RESTRICTION_PHRASES: readonly string[] = [
    'only',
    'just',
    'instead',
    'exclusively',
    'rather',
    'solely',
    'merely',
    'simply',
    'strictly',
    'purely',
    'afresh',
    'anew',
    'in\\s+(?:(?:its|their|that|this|the)\\s+)?place',
    'as\\s+(?:a\\s+)?replacement',
    'replac(?:e|es|ed|ing)',
    'from\\s+scratch',
];
/** The restriction words that also close a protection ("leave Vocals alone"), so a protection holds them. */
const PROTECTION_CLOSING_PHRASES: readonly string[] = [
    'alone',
    'on\\s+(?:its|their)\\s+own',
    'by\\s+(?:itself|themselves)',
];
/** The state phrases a protection closes on after its object ("keep the Drum Bus unchanged"). */
const PROTECTION_STATE_CLOSING_PHRASES: readonly string[] = [
    'unchanged',
    'untouched',
    'the\\s+same',
    'as\\s+(?:it\\s+)?is',
    'as\\s+proposed',
    'the\\s+way\\s+it\\s+is',
];
/**
 * The held states a protection may close on only at its clause's end, after a protection verb or a stay verb.
 * Elsewhere they describe use or state ("keep the drums locked to the grid", "the drums are frozen", "put it
 * back as it was"), so they are kept apart from the state phrases that close a protection wherever they stand.
 */
const PROTECTION_HELD_STATE_PHRASES: readonly string[] = [
    'locked',
    'frozen',
    'fixed',
    'safe',
    'as\\s+it\\s+was',
    'as\\s+they\\s+were',
];
const restrictionPattern = (phrases: readonly string[]) =>
    new RegExp(`(?:^|\\s)(?:${phrases.join('|')})(?:\\s|$)`, 'u');
const RESTRICTION_WORDS = restrictionPattern([...RESTRICTION_PHRASES, ...PROTECTION_CLOSING_PHRASES]);
/** The restriction words a clause qualifying a level may hold, leaving out the ones a protection closes on. */
const LEVEL_RESTRICTION_WORDS = restrictionPattern(RESTRICTION_PHRASES);

/**
 * The one closed word or phrase a restatement or protection clause may close on, read off its end as
 * an opening `please` is read off its start ("mute Keys please", "leave the Drum Bus unchanged
 * thanks"). Only the clause's last words are read, and only one entry, never what stands before it.
 */
const CLAUSE_CLOSING = /(^|[^\p{L}\p{N}□])(?:please|thanks|thank\s+you|instead)[^\p{L}\p{N}□]*$/iu;

/**
 * A clause's text without the one closing word or phrase it ends on, if any. A masked object name
 * (`□`) counts as a word, so a closing word before a name ("mute instead Bass") is never read off.
 */
function withoutClosingWord(text: string): string {
    const closing = CLAUSE_CLOSING.exec(text);
    return closing === null ? text : text.slice(0, closing.index + (closing[1]?.length ?? 0));
}

/** The index of a clause's first word that is no opening word: its verb, or the end when it has none. */
function findVerbIndex(tokens: readonly string[]): number {
    let index = 0;
    while (index < tokens.length) {
        const word = tokens[index];
        if (word === undefined) {
            break;
        }
        if (CLAUSE_OPENING_WORDS.has(word)) {
            index += 1;
        } else if (POLITE_OPENING_FIRST_WORDS.has(word) && tokens[index + 1] === 'you') {
            index += 2;
        } else {
            break;
        }
    }
    return index;
}

/**
 * The words of a clause with every object name masked, its opening words, the one closing word it
 * ends on and its articles left out.
 */
function readActionWords(masked: string): string[] {
    const tokens = normalizePromptText(withoutClosingWord(masked))
        .split(' ')
        .filter((word) => word.length > 0);
    return tokens.slice(findVerbIndex(tokens)).filter((word) => !ARTICLE_WORDS.has(word));
}

function isSameWords(left: readonly string[], right: readonly string[]): boolean {
    return left.length === right.length && left.every((word, index) => word === right[index]);
}

/**
 * The boolean a clause's action words state for a pending toggle, read from the action registry's own
 * true and false phrases for its type ("mute" and "unmute", "solo" and "unsolo", "arm" and "disarm"):
 * the clause's words, articles and opening words aside, must be exactly one such phrase. `null` when
 * they are none of them ("mute only", "mute off").
 */
function readToggle(
    clause: { masked: string },
    command: ProposalGroundingCommand
): { argument: string; value: boolean } | null {
    const words = readActionWords(clause.masked);
    const states = (phrases: readonly string[]) =>
        phrases.some((phrase) => isSameWords(words, normalizePromptText(phrase).split(' ')));
    for (const rule of getExecutableAppActionGroundingRules(command.type)?.valueRules ?? []) {
        if (rule.kind !== 'boolean-intent') {
            continue;
        }
        if (states(rule.truePhrases)) {
            return { argument: rule.argument, value: true };
        }
        if (states(rule.falsePhrases)) {
            return { argument: rule.argument, value: false };
        }
    }
    return null;
}

type ToggledChange =
    | { status: 'none' }
    | { status: 'several' }
    | { status: 'one'; index: number; value: { argument: string; toggled: boolean } };

/**
 * The pending toggle a figureless clause's toggle word changes ("unmute Bass" against a pending mute):
 * the one pending command it names whose value the word turns the other way, or `several` when it
 * names more than one command. `none` when its words state no toggle, or only the value each command
 * already takes, which restates it.
 */
function readToggledChange(
    clause: { masked: string },
    scoped: ReadonlyArray<{ index: number; command: ProposalGroundingCommand }>
): ToggledChange {
    const changed = scoped.flatMap((view) => {
        const toggle = readToggle(clause, view.command);
        return toggle === null || view.command.payload[toggle.argument] === toggle.value ? [] : [{ view, toggle }];
    });
    const [only] = changed;
    if (only === undefined) {
        return { status: 'none' };
    }
    if (scoped.length > 1) {
        return { status: 'several' };
    }
    return {
        status: 'one',
        index: only.view.index,
        value: { argument: only.toggle.argument, toggled: only.toggle.value },
    };
}

/**
 * A clause that would state another value for this pending command, in the kind of value it takes: a
 * toggle word turning its toggle the other way on the object it acts on ("unmute Bass"), a pan's side,
 * or a level in dB. `null` for any other value, or a toggle on an object with no name to state.
 */
function readExampleChange(command: ProposalGroundingCommand, context: ProjectContext): string | null {
    const toggle = getExecutableAppActionGroundingRules(command.type)?.valueRules.find(
        (rule) => rule.kind === 'boolean-intent'
    );
    if (toggle?.kind === 'boolean-intent') {
        const [phrase] = command.payload[toggle.argument] === true ? toggle.falsePhrases : toggle.truePhrases;
        const [target] = command.targets;
        if (phrase === undefined || target === undefined) {
            return null;
        }
        const name = refinementCardCommands.name(context, target.id);
        return name === target.id ? null : `${phrase} ${name}`;
    }
    if (command.type === 'setTrackPan') {
        return 'pan it 20% left';
    }
    return command.value?.unit === 'dB' ? 'make it 2 dB' : null;
}

/**
 * What to ask of a clause naming a pending command that does not restate it in the words that proposed
 * it, suggesting a change of the kind that command takes.
 */
function askRestatement(
    clauseText: string,
    own: readonly string[] | null,
    command: ProposalGroundingCommand,
    context: ProjectContext
): string {
    const asProposed = own === null || own.length === 0 ? '' : ` ("${own.join(' ')}")`;
    const example = readExampleChange(command, context);
    const instead = example === null ? '' : `, for example "${example}"`;
    return `"${clauseText}" does not restate the pending change in the words that proposed it${asProposed}. Say what it should be instead${instead}.`;
}

/** How a refinement clause states its action: the words it states it in, and the toggle value they name. */
export const refinementActionWords = {
    valueVerbs: VALUE_VERBS,
    movingVerbs: MOVING_VERBS,
    verbIndex: findVerbIndex,
    withoutClosingWord,
    restrictionWords: RESTRICTION_WORDS,
    levelRestrictionWords: LEVEL_RESTRICTION_WORDS,
    protectionStateClosingPhrases: PROTECTION_STATE_CLOSING_PHRASES,
    protectionHeldStatePhrases: PROTECTION_HELD_STATE_PHRASES,
    actionWords: readActionWords,
    isSame: isSameWords,
    toggle: readToggle,
    toggledChange: readToggledChange,
    askRestatement,
} as const;
