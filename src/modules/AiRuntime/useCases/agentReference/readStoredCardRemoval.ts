import { getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../models/ProjectContext';
import { readStoredCommandObjects, type ReadCommandRemoval } from '../../validators/admitProposalRefinement';

import { escapeRegExp } from './groundingStrategies/escapeRegExp';
import { getRetractionCues } from './groundingStrategies/getRetractionCues';
import { PROJECT_REFERENCE_MASK_GLYPH } from './groundingStrategies/maskProjectReferences';
import { maskStatedNames } from './groundingStrategies/maskStatedNames';
import { normalizePromptText } from './groundingStrategies/normalizePromptText';
import { resolveClauseActionIntent } from './groundingStrategies/resolveClauseActionIntent';
import { restoreStandaloneRetractionCues } from './groundingStrategies/restoreStandaloneRetractionCues';
import { withoutEnclosedNames } from './groundingStrategies/withoutEnclosedNames';
import { proposalCommandShape } from './proposalCommandShape';
import { readStatedName } from './readStatedName';
import { refinementCourtesy } from './refinementCourtesy';
import { refinementProtectionForms } from './refinementProtectionForms';
import { refinementRemovalReading } from './refinementRemovalReading';
import { refinementRequestReading, type ReferenceCandidate } from './refinementRequestReading';

type Command = Parameters<ReadCommandRemoval>[0]['command'];
type RemovalReading = ReturnType<ReadCommandRemoval>;

/** A name the request may state beside the project's own: a pending target id, or a pending creation's name. */
type ExtraName = { name: string; id: string };

type Mention = { id: string | null; start: number; end: number };

type Directive = { start: number; end: number; intention: 'remove' | 'preserve' };

type ClauseReading = { text: string; masked: string; mentions: Mention[]; directives: Directive[] };

type MentionIntention = { clause: ClauseReading; mention: Mention; intention: 'remove' | 'preserve' };

type PendingCreation = { command: Command; names: readonly string[]; hostIds: readonly string[] };

const PRESERVE_VERBS: readonly string[] = ['keep', 'retain', 'preserve', 'leave'];
const REMOVAL_VERBS: ReadonlySet<string> = new Set(refinementRequestReading.removalVerbs);
// The removal verbs come first, so "leave out" is read as one removal verb before "leave" alone.
const DIRECTIVE = new RegExp(
    `(?<![\\p{L}\\p{N}])(?:${[...refinementRequestReading.removalVerbs, ...PRESERVE_VERBS]
        .map((phrase) => phrase.split(' ').map(escapeRegExp).join('\\s+'))
        .join('|')})(?![\\p{L}\\p{N}])`,
    'giu'
);
const BINDING_WORDS: ReadonlySet<string> = new Set([
    'the',
    'new',
    'its',
    'pending',
    'proposed',
    'command',
    'change',
    'track',
    'clip',
    'pan',
    'panning',
    'mute',
    'gain',
    'fader',
    'level',
    'bypass',
    'from',
    'of',
    'on',
    'for',
]);
const ARTICLE_WORDS: ReadonlySet<string> = new Set(refinementRequestReading.articles);
const OPERATION_WORDS: ReadonlySet<string> = new Set(refinementRequestReading.operationWords);

/**
 * The words of an action type that name the kind of object it acts on rather than what it does to it.
 * "Drop the Bass track mute" names the Bass track, so `track` never drops `armTrack` or `soloTrack`.
 */
const OBJECT_KIND_WORDS: ReadonlySet<string> = new Set(['track', 'clip']);

/**
 * The word a removal names a command's operation by: a pan by `pan` or `panning`, a gain by `gain`,
 * `fader` or `level`, and any other by the last word of its type that names no kind of object (`mute`
 * for `muteTrack`, `arm` for `armTrack`, `lock` for `lockClip`).
 */
function operationPattern(actionType: string): RegExp | null {
    if (actionType === 'setTrackPan') {
        return /\bpan(?:ning)?\b/i;
    }
    if (actionType === 'setTrackGain') {
        return /\b(?:gain|fader|level)\b/i;
    }
    if (actionType === 'bypassDevice') {
        return /\bbypass\b/i;
    }
    const operation = actionType
        .match(/[A-Z][a-z]+|^[a-z]+/g)
        ?.map((word) => word.toLowerCase())
        .findLast((word) => !OBJECT_KIND_WORDS.has(word));
    return operation === undefined ? null : new RegExp(`\\b${operation}\\b`, 'i');
}

function quotedRanges(text: string): Array<{ start: number; end: number; contentEnd: number; complete: boolean }> {
    const ranges: Array<{ start: number; end: number; contentEnd: number; complete: boolean }> = [];
    let opened: { start: number; close: string } | null = null;
    for (let index = 0; index < text.length; index += 1) {
        const character = text[index];
        if (opened !== null) {
            if (character === opened.close) {
                ranges.push({ start: opened.start, end: index + 1, contentEnd: index, complete: true });
                opened = null;
            }
            continue;
        }
        if (character !== '"' && character !== "'" && character !== '“' && character !== '‘') {
            continue;
        }
        if (
            character === "'" &&
            /[\p{L}\p{N}]/u.test(text[index - 1] ?? '') &&
            /[\p{L}\p{N}]/u.test(text[index + 1] ?? '')
        ) {
            continue;
        }
        let close = character;
        if (character === '“') {
            close = '”';
        } else if (character === '‘') {
            close = '’';
        }
        opened = { start: index, close };
    }
    if (opened !== null) {
        ranges.push({ start: opened.start, end: text.length, contentEnd: text.length, complete: false });
    }
    return ranges;
}

function createdNameId(name: string): string {
    return `created:${normalizePromptText(name)}`;
}

/**
 * Every name the request is read against, longest first: every project object's, by the reader's own
 * candidates, beside the pending target ids and creation names. A name that is itself a binding word
 * ("gain", "pan") is read as that word, never as an object.
 */
function readCandidates(context: ProjectContext, extra: readonly ExtraName[]): ReferenceCandidate[] {
    const byName = new Map<string, Set<string>>(
        refinementRequestReading.candidates(context).map((candidate) => [candidate.name, new Set(candidate.denotes)])
    );
    for (const { name, id } of extra) {
        const normalized = normalizePromptText(name);
        const key = normalized.length > 0 ? normalized : name.trim();
        if (key.length === 0) {
            continue;
        }
        const ids = byName.get(key) ?? new Set<string>();
        ids.add(id);
        byName.set(key, ids);
    }
    return Array.from(byName, ([name, denotes]) => ({ name, denotes }))
        .filter((candidate) => !BINDING_WORDS.has(candidate.name))
        .sort((left, right) => right.name.length - left.name.length);
}

/** Each object's raw spellings, lowercased, so a name two objects share once normalized still tells them apart. */
function readSpellings(context: ProjectContext, extra: readonly ExtraName[]): Map<string, Set<string>> {
    const spellings = new Map<string, Set<string>>();
    const add = (raw: string | undefined, id: string) => {
        const key = (raw ?? '').trim().toLowerCase();
        if (key.length === 0) {
            return;
        }
        const ids = spellings.get(key) ?? new Set<string>();
        ids.add(id);
        spellings.set(key, ids);
    };
    for (const group of context.vcaGroups ?? []) {
        add(group.id, group.id);
        add(group.name, group.id);
    }
    for (const track of context.tracks) {
        add(track.id, track.id);
        add(track.name, track.id);
        for (const device of track.devices) {
            add(device.id, device.id);
            add(device.type, device.id);
            add(device.name, device.id);
            for (const parameter of device.parameters ?? []) {
                add(parameter.id, `${device.id}:${parameter.id}`);
                add(parameter.name, `${device.id}:${parameter.id}`);
            }
        }
        for (const clip of track.clips) {
            add(clip.id, clip.id);
            add(clip.name, clip.id);
        }
    }
    for (const { name, id } of extra) {
        add(name, id);
    }
    return spellings;
}

/** The one object a mention names: the only one its name denotes, or the only one spelled exactly as stated. */
function readMentionedId(
    denotes: ReadonlySet<string>,
    stated: string,
    spellings: ReadonlyMap<string, ReadonlySet<string>>
): string | null {
    const ids = Array.from(denotes);
    const spelled = spellings.get(stated.trim().toLowerCase());
    const narrowed = ids.length > 1 ? ids.filter((id) => spelled?.has(id) === true) : ids;
    return narrowed.length === 1 ? narrowed[0]! : null;
}

/**
 * The whole-name mentions a clause states, read longest name first. A name inside quotation marks
 * counts only when it is the whole quoted text, and then binds the quotation as a whole.
 */
function readMentions(
    text: string,
    candidates: readonly ReferenceCandidate[],
    spellings: ReadonlyMap<string, ReadonlySet<string>>
): Mention[] {
    const quotes = quotedRanges(text);
    return refinementRequestReading.references(text, candidates).flatMap((reference) => {
        const quote = quotes.find((range) => reference.start < range.end && reference.end > range.start);
        if (
            quote !== undefined &&
            (!quote.complete || reference.start !== quote.start + 1 || reference.end !== quote.contentEnd)
        ) {
            return [];
        }
        return [
            {
                id: readMentionedId(reference.denotes, text.slice(reference.start, reference.end), spellings),
                start: quote?.start ?? reference.start,
                end: quote?.end ?? reference.end,
            },
        ];
    });
}

/**
 * Whether a clause is a bare object name and nothing else: one mention, after nothing but articles and
 * before at most one operation word ("the vocal gain"). Only such a clause continues a removal, so a
 * clause saying anything of the object ("the Vocals gain stays", "vocals fader up") never removes it.
 */
function isBareObjectClause(text: string, mentions: readonly Mention[]): boolean {
    const [only] = mentions;
    if (only === undefined || mentions.length !== 1) {
        return false;
    }
    const wordsOf = (part: string) =>
        normalizePromptText(part)
            .split(' ')
            .filter((word) => word.length > 0);
    const after = wordsOf(text.slice(only.end));
    return (
        wordsOf(text.slice(0, only.start)).every((word) => ARTICLE_WORDS.has(word)) &&
        after.length <= 1 &&
        after.every((word) => OPERATION_WORDS.has(word))
    );
}

/**
 * Whether nothing but binding words and other object names follows a removal's object and its operation
 * word to the end of the clause, past the reference trailers the refinement reader reads ("too",
 * "please", "from the card"). Any other word after them ("drop the snare gain a bit") says something of
 * the object a removal does not, so the clause keeps it rather than removing it.
 */
function endsAtObject(clause: Pick<ClauseReading, 'text' | 'mentions'>, from: number): boolean {
    let rest = '';
    let cursor = from;
    for (const mention of clause.mentions) {
        if (mention.end <= cursor) {
            continue;
        }
        rest += ` ${clause.text.slice(cursor, Math.max(cursor, mention.start))}`;
        cursor = mention.end;
    }
    rest += ` ${clause.text.slice(cursor)}`;
    return refinementRequestReading
        .stripTrailers(normalizePromptText(rest))
        .split(' ')
        .every((word) => word.length === 0 || BINDING_WORDS.has(word) || OPERATION_WORDS.has(word));
}

/**
 * The directives a clause states, outside quotation marks. A removal verb removes only when nothing but
 * the shared openers stand before it, and in a clause stating a figure it changes a level, so it is no
 * directive at all ("drop the Vocals gain to -1 dB"). A bare object name right after a removal
 * continues it ("remove the guitar pan and the vocal gain").
 */
function readDirectives(clause: { text: string; masked: string }, continuesRemoval: boolean): Directive[] {
    const quotes = quotedRanges(clause.text);
    const changesLevel = refinementRequestReading.statesFigure(clause);
    const directives = Array.from(clause.text.matchAll(DIRECTIVE)).flatMap((match): Directive[] => {
        const start = match.index;
        if (quotes.some((quote) => start >= quote.start && start < quote.end)) {
            return [];
        }
        const isRemovalVerb = REMOVAL_VERBS.has(normalizePromptText(match[0]));
        if (isRemovalVerb && changesLevel) {
            return [];
        }
        const opens = isRemovalVerb && refinementRequestReading.opensRemoval(clause.text.slice(0, start));
        return [{ start, end: start + match[0].length, intention: opens ? 'remove' : 'preserve' }];
    });
    if (directives.length === 0 && continuesRemoval && !changesLevel) {
        return [{ start: 0, end: 0, intention: 'remove' }];
    }
    return directives;
}

/** The request's clauses, cut by the shared clause splitter, each with its mentions and directives. */
function readRequest(prompt: string, context: ProjectContext, extra: readonly ExtraName[]): ClauseReading[] {
    const candidates = readCandidates(context, extra);
    const spellings = readSpellings(context, extra);
    let continuesRemoval = false;
    return refinementRequestReading.clauses(prompt, context).map((clause) => {
        const mentions = readMentions(clause.text, candidates, spellings);
        const directives = readDirectives(clause, continuesRemoval && isBareObjectClause(clause.text, mentions));
        const lastMention = mentions.at(-1);
        continuesRemoval =
            directives.some((directive) => directive.intention === 'remove') &&
            lastMention !== undefined &&
            endsAtObject({ text: clause.text, mentions }, lastMention.end);
        return { text: clause.text, masked: clause.masked, mentions, directives };
    });
}

function onlyBindingWords(text: string): boolean {
    return (
        text === '' ||
        text
            .toLowerCase()
            .split(/\s+/)
            .every((word) => BINDING_WORDS.has(word))
    );
}

function intentionForMention(input: {
    clause: ClauseReading;
    index: number;
    /** The word the operation is named by, or `null` when the mention names the whole change, as a created object's name does. */
    operation: RegExp | null;
}): 'remove' | 'preserve' | null {
    const { clause, index, operation } = input;
    const { text, mentions, directives } = clause;
    const mention = mentions[index]!;
    const previousEnd = mentions[index - 1]?.end ?? 0;
    const directive = directives.findLast((entry) => entry.start >= previousEnd && entry.end <= mention.start);
    if (!directive) {
        return null;
    }
    const beforeTarget = text.slice(directive.end, mention.start).trim();
    if (!onlyBindingWords(beforeTarget)) {
        return null;
    }
    if (operation === null) {
        return settleIntention(directive.intention, clause, mention.end);
    }
    const nextDirective = directives.find((entry) => entry.start > mention.end)?.start;
    const nextTarget = mentions[index + 1]?.start;
    const end = Math.min(nextDirective ?? text.length, nextTarget ?? text.length);
    const afterTarget = text.slice(mention.end, end);
    const afterMatch = operation.exec(afterTarget);
    const beforeOperation = afterMatch === null ? '' : afterTarget.slice(0, afterMatch.index).trim();
    if (
        (afterMatch !== null && !onlyBindingWords(beforeOperation)) ||
        (!operation.test(beforeTarget) && afterMatch === null)
    ) {
        return null;
    }
    const objectEnd = afterMatch === null ? mention.end : mention.end + afterMatch.index + afterMatch[0].length;
    return settleIntention(directive.intention, clause, objectEnd);
}

/** A removal stands only when nothing follows its object and operation word; otherwise the clause keeps it. */
function settleIntention(
    intention: Directive['intention'],
    clause: ClauseReading,
    objectEnd: number
): Directive['intention'] {
    return intention === 'remove' && !endsAtObject(clause, objectEnd) ? 'preserve' : intention;
}

/** Each mention of this id a directive governs, by clause, with what the directive asks of it. */
function readMentionIntentions(
    reading: readonly ClauseReading[],
    id: string,
    operation: RegExp | null
): MentionIntention[] {
    return reading.flatMap((clause) =>
        clause.mentions.flatMap((mention, index) => {
            if (mention.id !== id) {
                return [];
            }
            const intention = intentionForMention({ clause, index, operation });
            return intention === null ? [] : [{ clause, mention, intention }];
        })
    );
}

/** Whether every clause naming this id with a directive removes it, and at least one does. */
function removesMentioned(intentions: readonly MentionIntention[]): boolean {
    return (
        intentions.some((entry) => entry.intention === 'remove') &&
        !intentions.some((entry) => entry.intention === 'preserve')
    );
}

/**
 * The hosts a removal names after the created object it removes, across binding words only ("the
 * compressor from Bass", "the compressor on Bass"), whether or not a pending creation is on them.
 */
function findNamedHosts(entry: MentionIntention): Set<string> {
    const { clause, mention } = entry;
    return new Set(
        clause.mentions.flatMap((host) => {
            if (host.id === null || host.start < mention.end) {
                return [];
            }
            return onlyBindingWords(clause.text.slice(mention.end, host.start).trim()) ? [host.id] : [];
        })
    );
}

function readPendingCreations(pendingActions: readonly Command[], context: ProjectContext): PendingCreation[] {
    return pendingActions.flatMap((pending): PendingCreation[] => {
        const { created, targetIds } = readStoredCommandObjects(pending, proposalCommandShape.createdObject, context);
        return created === null ? [] : [{ command: pending, names: created.names, hostIds: targetIds }];
    });
}

/**
 * A creation is dropped by the name of what it creates ("remove the compressor"), which names the whole
 * change; the id minted for it names nothing the user can say. That removal must pick out exactly this
 * one pending creation, by its name and the host named after it ("remove the compressor from Bass") or
 * by a name no other pending creation shares. A removal naming no host for a name several pending
 * creations share asks which one; one picking out none removes nothing.
 */
function readCreationRemoval(input: {
    prompt: string;
    command: Command;
    names: readonly string[];
    pendingActions: readonly Command[];
    actions: readonly Command[];
    context: ProjectContext;
}): RemovalReading {
    const creations = readPendingCreations(input.pendingActions, input.context);
    const extra = creations.flatMap((creation) => [
        ...creation.names.map((name) => ({ name, id: createdNameId(name) })),
        ...creation.hostIds.map((id) => ({ name: id, id })),
    ]);
    const reading = readRequest(input.prompt, input.context, extra);
    let ambiguous: { name: string; hostIds: ReadonlySet<string> } | null = null;
    for (const name of input.names) {
        const intentions = readMentionIntentions(reading, createdNameId(name), null);
        if (!removesMentioned(intentions)) {
            continue;
        }
        const sameName = creations.filter((creation) =>
            creation.names.some((candidate) => candidate.toLowerCase() === name.toLowerCase())
        );
        const hostIds = new Set(sameName.flatMap((creation) => creation.hostIds));
        for (const entry of intentions) {
            const hosts = findNamedHosts(entry);
            if (hosts.size === 0 && sameName.length > 1) {
                ambiguous = { name, hostIds };
                continue;
            }
            const onNamedHost = sameName.filter((creation) => creation.hostIds.some((id) => hosts.has(id)));
            const picked = hosts.size === 0 ? sameName : onNamedHost;
            if (picked.length === 1 && picked[0]!.command === input.command) {
                return settleRemoval(reading, readProtectionScope(input.pendingActions, input.actions, input.context));
            }
        }
    }
    if (ambiguous !== null) {
        const hosts = Array.from(
            ambiguous.hostIds,
            (id) => input.context.tracks.find((track) => track.id === id)?.name ?? id
        );
        return {
            status: 'ambiguous',
            reason: `The request removes "${ambiguous.name}", which more than one pending change creates. Which one should go? Name where it is, as in "remove the ${ambiguous.name} from ${hosts[0] ?? 'that track'}" (${hosts.join(' or ')}).`,
        };
    }
    return { status: 'keeps' };
}

type ProtectionScope = Parameters<typeof refinementProtectionForms.read>[1] & {
    /** The names the refined batch gives the objects it creates or renames. */
    statedNames: readonly string[];
    /** The verb word of each command type the refined batch adds and the card holds none of. */
    addedVerbs: ReadonlySet<string>;
};

function readVerbWord(commandType: string): string {
    return (/^[a-z]+/u.exec(commandType)?.[0] ?? commandType).toLowerCase();
}

/**
 * The project objects a clause can protect, every object id a pending command of the card acts on, and
 * the verb word each added command type states ("import" for `importStemSet`).
 */
function readProtectionScope(
    pendingActions: readonly Command[],
    actions: readonly Command[],
    context: ProjectContext
): ProtectionScope {
    const heldTypes = new Set(pendingActions.map((pending) => pending.type));
    return {
        statedNames: actions.flatMap((action) => readStatedName(action.payload)),
        addedVerbs: new Set(actions.filter((action) => !heldTypes.has(action.type)).map((a) => readVerbWord(a.type))),
        candidates: refinementRequestReading.candidates(context),
        pendingIds: new Set(
            pendingActions.flatMap(
                (pending) => readStoredCommandObjects(pending, proposalCommandShape.createdObject, context).targetIds
            )
        ),
    };
}

/** Whether a clause is a closed protection naming whole project objects the batch changes none of. */
function protectsOffCardObjects(words: string, scope: ProtectionScope): boolean {
    return refinementProtectionForms.read(words, scope)?.kind === 'protects';
}

/** Whether a clause opens or names the verb of a command the refined batch adds, so it describes that addition. */
function statesAddedVerb(words: string, scope: ProtectionScope): boolean {
    return words.split(' ').some((word) => scope.addedVerbs.has(word));
}

/** Whether a clause names no object, states no figure and no action, and is no closed filler or courtesy. */
function statesNoAction(
    clause: ClauseReading,
    words: string,
    catalog: ReturnType<typeof getExecutableAppActionGroundingCatalog>
): boolean {
    return (
        words.length > 0 &&
        clause.mentions.length === 0 &&
        !refinementRequestReading.statesFigure(clause) &&
        resolveClauseActionIntent(clause.masked, catalog) === null &&
        !refinementCourtesy.filler.has(words) &&
        !refinementCourtesy.clauses.has(
            refinementRequestReading.withoutLeadingConnectors(normalizePromptText(clause.masked))
        )
    );
}

/**
 * The first clause beside a removal that may withdraw or qualify it, read as the refinement reader
 * reads a clause it cannot consume: one stating a negation ("or not", "never mind", "without changing
 * anything else"), or one stating no action, naming no object and stating no figure that is not exactly
 * one entry of the closed filler or courtesy list ("actually keep it", "no wait", "scratch that", "only
 * if it's loud"). A clause that itself removes is the removal, and one stating an action ("add an EQ")
 * asks for a change the batch answers, so neither stands beside it.
 */
function isSplitActuallyNo(previousMasked: string | null, maskedForCues: string): boolean {
    return (
        previousMasked !== null &&
        /\bactually\s*$/iu.test(previousMasked) &&
        /^\s*no(?:\s+(?:please|thanks|thank\s+you))?[\s.!?)']*$/iu.test(maskedForCues)
    );
}

function findUnreadQualifier(reading: readonly ClauseReading[], scope: ProtectionScope): ClauseReading | null {
    const catalog = getExecutableAppActionGroundingCatalog();
    let describesAddition = false;
    let previousMasked: string | null = null;
    for (const clause of reading) {
        const maskedForCues = maskRemovalClauseForCues(clause, scope.statedNames);
        if (isSplitActuallyNo(previousMasked, maskedForCues)) {
            return clause;
        }
        const verdict = readClauseBesideRemoval({ clause, describesAddition, scope, catalog, maskedForCues });
        if (verdict.unread) {
            return clause;
        }
        describesAddition = verdict.describesAddition;
        previousMasked = maskedForCues;
    }
    return null;
}

type ClauseBesideRemoval = {
    /** Whether the clause may withdraw or qualify the removal and the refinement reader cannot consume it. */
    unread: boolean;
    /** Whether the clauses after this one still go on describing a command the batch adds. */
    describesAddition: boolean;
};

function maskRemovalClauseForCues(clause: ClauseReading, statedNames: readonly string[]): string {
    const withCreatedMasked = clause.masked.split('');
    for (const mention of clause.mentions) {
        if (mention.id?.startsWith('created:')) {
            withCreatedMasked.fill(PROJECT_REFERENCE_MASK_GLYPH, mention.start, mention.end);
        }
    }
    const statedMasked = withoutEnclosedNames(maskStatedNames(withCreatedMasked.join(''), statedNames));
    return restoreStandaloneRetractionCues(clause.text, statedMasked);
}

function readClauseBesideRemoval(input: {
    clause: ClauseReading;
    describesAddition: boolean;
    scope: ProtectionScope;
    catalog: ReturnType<typeof getExecutableAppActionGroundingCatalog>;
    maskedForCues: string;
}): ClauseBesideRemoval {
    const { clause, describesAddition, scope, catalog, maskedForCues } = input;
    // A retraction withdraws the removal and the addition it follows alike, even worded as a removal
    // ("skip it"), and a described addition's continuation ("using the published values") is never one.
    if (getRetractionCues(maskedForCues.toLocaleLowerCase()).length > 0) {
        return { unread: true, describesAddition };
    }
    if (clause.directives.some((directive) => directive.intention === 'remove')) {
        return { unread: false, describesAddition: false };
    }
    // Read with a trailing space, so a clause of connectors alone (the "And" the splitter cuts
    // off "And then remove …") reads as empty rather than as a word.
    const words = refinementRequestReading.withoutLeadingConnectors(`${normalizePromptText(clause.text)} `).trim();
    if (
        refinementProtectionForms.readsRestOfMix(words) ||
        protectsOffCardObjects(words, scope) ||
        statesOnlyReferenceTrailers(words)
    ) {
        return { unread: false, describesAddition };
    }
    if (refinementRequestReading.statesNegation(clause)) {
        return { unread: true, describesAddition };
    }
    // A clause naming an added command's verb opens its description, which the clauses the
    // splitter cut from it ("… the published gain and pan values") go on with.
    const describesAdditionNow = statesAddedVerb(words, scope) || (describesAddition && clause.mentions.length === 0);
    return {
        unread: !describesAdditionNow && statesNoAction(clause, words, catalog),
        describesAddition: describesAdditionNow,
    };
}

/** Whether a clause is only the reference trailers a removal closes on, which the splitter cut off after a comma. */
function statesOnlyReferenceTrailers(words: string): boolean {
    return words.length > 0 && refinementRequestReading.stripTrailers(words).trim() === '';
}

/** A removal the request reads, unless a clause beside it may withdraw or qualify it, which is asked. */
function settleRemoval(reading: readonly ClauseReading[], scope: ProtectionScope): RemovalReading {
    const qualifier = findUnreadQualifier(reading, scope);
    if (qualifier === null) {
        return { status: 'removes' };
    }
    return {
        status: 'ambiguous',
        reason: refinementRemovalReading.askQualifierBesideRemoval(qualifier.text),
    };
}

/**
 * Whether a request expressly drops one command of the stored card it refines, read in the same
 * clauses, whole names and removal vocabulary the refinement reader reads a card with a grounding
 * basis by. A command acting on objects is dropped by its own target and operation, every object id
 * it states named by a removal verb opening its clause and no clause keeping it; a creation by the
 * name of what it creates. A removal beside a clause that may withdraw or qualify it is asked.
 */
export const readStoredCardRemoval: ReadCommandRemoval = ({ prompt, command, pendingActions, actions, context }) => {
    const { created, targetIds } = readStoredCommandObjects(command, proposalCommandShape.createdObject, context);
    if (created !== null) {
        return readCreationRemoval({ prompt, command, names: created.names, pendingActions, actions, context });
    }
    const operation = operationPattern(command.type);
    if (targetIds.length === 0 || operation === null) {
        return { status: 'keeps' };
    }
    const existingNames = new Set(refinementRequestReading.candidates(context).map((candidate) => candidate.name));
    const creationExtra = readPendingCreations(pendingActions, context).flatMap((creation) =>
        creation.names
            .filter((name) => !existingNames.has(normalizePromptText(name)))
            .map((name) => ({ name, id: createdNameId(name) }))
    );
    const reading = readRequest(prompt, context, [...targetIds.map((id) => ({ name: id, id })), ...creationExtra]);
    const removes = targetIds.every((id) => removesMentioned(readMentionIntentions(reading, id, operation)));
    if (!removes) {
        return { status: 'keeps' };
    }
    return settleRemoval(reading, readProtectionScope(pendingActions, actions, context));
};
