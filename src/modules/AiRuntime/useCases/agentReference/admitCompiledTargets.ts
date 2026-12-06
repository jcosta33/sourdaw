import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext, type ProjectContextTrack } from '../../models/ProjectContext';
import { type BoundRequestProtections } from '../../models/ProposalGroundingBasis';
import {
    type SemanticCommandListMatch,
    type SemanticCommandListRoleFamily,
    type SemanticCommandListSelector,
} from '../../models/SemanticCommandList';
import { resolveRoleFamily } from '../canonicalRoleFamilies';

import { blankRanges } from './blankRanges';
import { findAgentReferenceNameSpans, type AgentReferenceTextRange } from './findAgentReferenceNameSpans';
import { DEMONSTRATIVE_TRACK_REFERENCE, findBackReference, SELECTION_PRONOUN } from './findBackReference';
import { getApplicationProtectedObjects } from './getApplicationProtectedObjects';
import { type AgentReferenceNamedRange } from './getBestAgentReferenceNameRanges';
import { findTrackControlRestrictionStarts } from './groundingStrategies/findTrackControlRestrictionStarts';
import { getPromptClauses } from './groundingStrategies/getPromptClauses';
import { maskProjectReferences } from './groundingStrategies/maskProjectReferences';
import { maskQuotedLabels } from './groundingStrategies/maskQuotedLabels';
import { resolveClauseActionIntent } from './groundingStrategies/resolveClauseActionIntent';
import { hasExplicitTrackSelection } from './hasExplicitTrackSelection';
import { holdsFragmentAtWordStart } from './holdsFragmentAtWordStart';
import { namesTrackSelectorForm } from './namesTrackSelectorForm';
import { normalizeAgentReferenceText } from './normalizeAgentReferenceText';
import { readExplicitProtections } from './readExplicitProtections';
import { readFamilyStatement, type FamilyStatement } from './readFamilyStatement';
import { hasNumericTrackPositionSyntax, readNumericTrackPositionIds } from './readNumericTrackPositionIds';
import { readOnce } from './readOnce';
import { readStatedNaming, STATED_NAME_FORMS } from './readStatedNaming';
import { readTrackPosition } from './readTrackPosition';
import { resolveAgentReference, type ResolveAgentReferenceInput } from './resolveAgentReference';
import { scopeToInstruction } from './scopeToInstruction';

/*
 * Compiled target authority (#5295).
 *
 * A compiled command list proves which objects its selectors resolve to, never that the user asked
 * for them. This check closes one hole: a selector that picks an object by a name or id the request
 * never states. Every target the request protects or excludes is refused. What the request states is
 * the shared reference resolver's own reading of it, never a matcher of this file's: the resolver's
 * `naming` mode, which reads an object by its literal id or its whole name, case, diacritics and
 * punctuation folded, its words joined across space and any dash ("hi hat" states Hi-Hat, "Lead-Vocal"
 * Lead Vocal), and across other punctuation where the name has it there or unless the words before it
 * name another object by themselves and another object's name starts past it ("drums/bus" states
 * Drums Bus beside Drums, "bass/guitar" Bass Guitar beside Guitar, while "Bass & Drums" states no Bass
 * Drums beside Bass and Drums, nor "Bass & Drum Bus" a Bass Drum beside Bass and a Drum Bus), never
 * lengthened by punctuation closing it ("Lead?!" states Lead as closely as Lead?), against every
 * candidate whatever selection the request refers to, and takes the final word of a name in either
 * grammatical number ("the vocal" states Vocals), a form the direct route
 * leaves to its approximate reading. Each stated range names only the objects whose names read it
 * best, so "Vocal" states Vocal and not Vocals, "Café" states Café and not Cafe however either is
 * composed, "Hi–Hat" states Hi-Hat and not Hi Hat, and "Drum Bus" states the bus and not Drum.
 *
 * A selector's whole-name pick and an owner-track pick are stated when that reading names their
 * target or owner track. A name fragment is stated for a target it picks when it occurs as a whole
 * word, in either number, outside every range that states a longer whole name of another object, so
 * "the Drum Bus" states a "Bus" fragment for the Drum Bus and never for the FX Bus, while "the guitars"
 * states a "guitar" fragment for Guitar 2 beside the Guitar track. Once the request names or selects
 * any track, a fragment picks an object a track owns (a device, clip or automation lane) only on one
 * of those tracks, however the request phrases the owner, so "bypass the EQ on Vocals", "bypass the
 * Vocals EQ" and "bypass Vocals' EQ" never state the EQ on Keys, nor "mute the Vocals Verse clip" the
 * Verse clip on Keys; a request naming and selecting no track ("bypass every EQ") leaves the owner
 * open, and so does a selector that also picks by kind, role, role family, tag, device type or
 * condition ("bypass the EQ on Vocals and all MIDI tracks"). The text read is the whole request less its
 * restrictions, the values any call of the batch writes and every other instruction naming its own
 * tracks, where an instruction is the clause the direct route grounds an action in with the clauses
 * continuing it, so another instruction's name never picks the call's target ("set Vocals volume to
 * 75% and mute Keys" states no Keys gain). An instruction names tracks when it states them in any
 * form a selector picks by: a name, id or position, a role phrase, a family word, or a whole word
 * of a track name ("mute the pad" names Synth Pad). Text giving no instruction always
 * counts ("Mute Vocals. Keys too.", "Turn down these tracks by 3 dB\nBass\nDrums"). Only an
 * instruction that refers back, naming no track before that reference (a word naming the device it
 * adds or acts with names none: "Mute Vocals. Add a reverb to it." beside a Reverb Bus), keeps earlier
 * instructions naming tracks: every one for "them" ("Mute Vocals. Mute Keys. Pan them left."), the nearest for
 * "it" or "that track"; a call no clause grounds reads the whole request. A selection reference
 * ("this track", "the selected track", "it" or "its" outside every object name for the selected
 * track) that resolves to the picked objects states those picks only when the text names no object of that kind, by name, id or, for a track, position, or
 * lists the reference beside one it names ("add an EQ to Vocals and this track"), so "set Vocals
 * volume so it sits better" never stands for the selected Keys, nor "set the first track volume so it
 * sits better", nor "bypass the EQ on Play It". A fragment picks a target only where it starts a
 * word of the target's name, a camel-case one included, so "guitar" picks Guitar1 and BassGuitar and
 * "pad" never picks Launchpad.
 *
 * A role-family selection is admitted only for the roles the instruction states: one naming the
 * family only through a narrower role phrase holding its word ("the lead vocal") admits the tracks of
 * that role alone. Literal targets, owner-track picks in a request that names and selects no track,
 * and selections by role, a role family the instruction names, kind, device type, tag, condition or no
 * filter at all, are taken as the compiler resolved them, subject to the protections above. The
 * request's protections, named, by role family or by role, read by the shared protection reader,
 * subtract their objects ("..., not the vocals", "but not the backing vocals", "skip Keys").
 */

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;
type Capability = ResolveAgentReferenceInput['capability'];

/** The selector a compiled call's targets came from, read from the compiler's evidence. */
export type CompiledSelectorTerms = {
    /** The argument the selector resolves; any other target argument of the call is literal. */
    targetArgument?: string;
    where?: SemanticCommandListSelector['where'];
    match?: SemanticCommandListMatch;
};

/** What every compiled call of one batch shares: one request, read against one catalog. */
export type CompiledTargetBatchTerms = {
    catalog: GroundingCatalog;
    /** Every id the compiled list's own selectors excluded or protected. */
    compilerExcludedIds: ReadonlySet<string>;
    /** The whole original request, where protections, exclusions and naming evidence are read. */
    prompt: string;
    requestProtections?: BoundRequestProtections;
    /** The text values every call of the batch writes ("Bass Drum" for a rename). */
    valueTexts: readonly string[];
};

/** What one compiled call of the batch adds to the batch's terms. */
export type CompiledTargetCallTerms = {
    /** The target argument the targets are compiled for. */
    argument: string;
    capability: Capability;
    context: ProjectContext;
    dependencyId?: string;
    /**
     * Set when each target already resolved against the request the way a direct call does; that
     * resolution is the naming evidence, so only the request's protections remain to apply.
     */
    referenceResolved: boolean;
    /** The selector the call's targets came from, absent when the compiler named every one literally. */
    selectorTerms?: CompiledSelectorTerms;
    /** Where the request states the instruction asking for this call's change; absent when no clause does. */
    instruction?: AgentReferenceTextRange | undefined;
    targetIds: readonly string[];
};

type CompiledTargetAuthorityInput = CompiledTargetBatchTerms & CompiledTargetCallTerms;

/** Everything the request is read by, short of the targets a call asks it to authorize. */
type RequestReadingInput = Omit<CompiledTargetAuthorityInput, 'referenceResolved' | 'targetIds'>;

/** Whether the request authorizes every target a compiled call resolved for one argument. */
export type CompiledTargetAdmission = (call: CompiledTargetCallTerms) => CompiledTargetAuthority;

export type CompiledTargetAuthority =
    { status: 'admitted' } | { status: 'refused'; reason: 'protected-or-excluded' | 'unauthorized' };

/**
 * Owned capabilities whose candidates the resolver narrows to a track dependency's objects; it reads
 * no dependency for a clip or an automation lane, so their whole names are read against the owner
 * the request qualifies or selects alone.
 */
const TRACK_DEPENDENT_CAPABILITIES: ReadonlySet<Capability> = new Set<Capability>([
    'device',
    'sidechain-capable-device',
]);

const ADMITTED: CompiledTargetAuthority = { status: 'admitted' };
const UNAUTHORIZED: CompiledTargetAuthority = { status: 'refused', reason: 'unauthorized' };
const PROTECTED: CompiledTargetAuthority = { status: 'refused', reason: 'protected-or-excluded' };

function readStatedIds(text: string, capability: Capability, context: ProjectContext, dependencyId?: string) {
    return readStatedNaming(text, capability, context, dependencyId).ids;
}

/** Objects of the capability the text names by literal id or whole name, or refers to as the selection. */
function readReferencedIds(
    text: string,
    capability: Capability,
    context: ProjectContext,
    dependencyId?: string
): string[] {
    const selectedIds = resolveAgentReference({
        prompt: text,
        assertedId: undefined,
        capability,
        context,
        dependencyId,
    })
        .candidates.filter((candidate) => candidate.evidence.includes('selection'))
        .map((candidate) => candidate.id);
    return [...new Set([...readStatedIds(text, capability, context, dependencyId), ...selectedIds])];
}

type ReferenceReader = (
    text: string,
    capability: Capability,
    context: ProjectContext,
    dependencyId?: string
) => string[];

/**
 * The objects the reader finds in the text, reading an owned object against every track the text
 * names as well, so "the EQ on Vocals and the EQ on Keys" names both EQs although no single owner
 * holds them.
 */
function readWithNamedOwners(
    read: ReferenceReader,
    text: string,
    capability: Capability,
    context: ProjectContext,
    dependencyId?: string
): string[] {
    const named = read(text, capability, context, dependencyId);
    if (dependencyId !== undefined || !TRACK_DEPENDENT_CAPABILITIES.has(capability)) {
        return named;
    }
    const ownedByNamedTracks = read(text, 'track', context).flatMap((trackId) =>
        read(text, capability, context, trackId)
    );
    return [...new Set([...named, ...ownedByNamedTracks])];
}

/** Every object the track owns: its devices, its clips and its automation lanes. */
function getTrackOwnedObjectIds(trackId: string, context: ProjectContext): string[] {
    const laneIds = (context.automationLanes ?? []).filter((lane) => lane.trackId === trackId).map((lane) => lane.id);
    const track = context.tracks.find((candidate) => candidate.id === trackId);
    if (track === undefined) {
        return laneIds;
    }
    return [...track.devices.map((device) => device.id), ...track.clips.map((clip) => clip.id), ...laneIds];
}

/** The track owning a device, clip or automation lane. */
function findObjectOwner(id: string, context: ProjectContext): ProjectContextTrack | undefined {
    return context.tracks.find((track) => getTrackOwnedObjectIds(track.id, context).includes(id));
}

/** The name of every object in the project, which a value or fragment read in the text never runs into. */
function getProjectObjectNames(context: ProjectContext): string[] {
    const trackNames = context.tracks.flatMap((track) => [
        track.name,
        ...track.clips.map((clip) => clip.name),
        ...track.devices.flatMap((device) => (device.name === undefined ? [] : [device.name])),
    ]);
    const laneNames = (context.automationLanes ?? []).map((lane) => lane.name);
    const layerNames = (context.adjustmentLayers ?? []).map((layer) => layer.name);
    return [...trackNames, ...laneNames, ...layerNames];
}

/** A phrase that may stand for the selection: "this track", "the selected track", "the current track", "it" or "its". */
const SELECTION_REFERENCE =
    /\b(?:this|(?:the\s+)?(?:selected|current))(?:\s+(?:audio|midi|bus|folder))?\s+track\b|\bits?\b/giu;

/**
 * What lies between two members of one list, past any punctuation closing the first: a comma, "and",
 * "or" or "also", with the preposition and article a member may repeat ("Vocals, and also to it", "this
 * track and on Vocals").
 */
const LIST_JOINER = /^[\s,)\]"'’”]*(?:(?:and|or)\s+)?(?:also\s+)?(?:(?:to|on|for|in|of)\s+)?(?:the\s+)?$/iu;
const LIST_CONJUNCTION = /,|\b(?:and|or|also)\b/iu;

function joinsAsListMembers(between: string): boolean {
    return LIST_JOINER.test(between) && LIST_CONJUNCTION.test(between);
}

/** The text with every range stating the name of an object in the project blanked out. */
function maskObjectNames(text: string, context: ProjectContext): string {
    const names = getProjectObjectNames(context);
    const spans = names.flatMap((name) => findAgentReferenceNameSpans(text, name, STATED_NAME_FORMS, names));
    return blankRanges(text, spans, ' ');
}

/** Whether "it" or "its" occurs outside every object name: "Play It" names a track, not the selection. */
function mentionsSelectionPronoun(text: string, context: ProjectContext): boolean {
    return SELECTION_PRONOUN.test(maskObjectNames(text, context));
}

/**
 * Whether a selection reference outside every object name is listed beside a name of the capability
 * the text states: "Kick (In) and this track", "Vocals, and also to it", never "Vocals so it sits
 * better" or "Vocals to match this track".
 */
function listsSelectionBesideName(text: string, capability: Capability, context: ProjectContext): boolean {
    const { nameRanges } = readStatedNaming(text, capability, context);
    return Array.from(maskObjectNames(text, context).matchAll(SELECTION_REFERENCE)).some((reference) => {
        const start = reference.index;
        const end = start + reference[0].length;
        return nameRanges.some((name) =>
            joinsAsListMembers(name.end <= start ? text.slice(name.end, start) : text.slice(end, name.start))
        );
    });
}

/**
 * Whether the text's selection reference may stand for the selection: when the text names no object
 * of the capability, a track by position included ("the first track"), or lists the reference beside
 * one it names.
 */
function readsSelectionReference(text: string, capability: Capability, context: ProjectContext): boolean {
    const namesObject =
        capability === 'track' ? namesTrack(text, context) : namesObjectByName(text, capability, context);
    return !namesObject || listsSelectionBesideName(text, capability, context);
}

/**
 * Whether the text refers to the selected track: "this track", "the selected track" or "that track"
 * whatever is selected, or "it" or "its" outside every object name while a track is selected, when the
 * text names no track or lists the pronoun beside one ("bypass the EQ on Vocals so it sounds clearer"
 * refers to Vocals alone).
 */
function refersToSelectedTrack(text: string, context: ProjectContext): boolean {
    if (hasExplicitTrackSelection(text) || DEMONSTRATIVE_TRACK_REFERENCE.test(normalizeAgentReferenceText(text))) {
        return true;
    }
    return (
        context.selectedTrackId !== null &&
        mentionsSelectionPronoun(text, context) &&
        readsSelectionReference(text, 'track', context)
    );
}

/**
 * Whether every predicate of the selector's match is a name fragment. One that also picks by kind,
 * role, role family, tag, device type or condition ("the EQ on Vocals and all MIDI tracks") reaches
 * owners the request selects by those, so its owners are taken as the compiler resolved them.
 */
function picksByNameAlone(terms: CompiledSelectorTerms | undefined): boolean {
    const predicates = [terms?.match?.all, terms?.match?.any].flatMap((list) => list ?? []);
    return predicates.every((predicate) => 'nameIncludes' in predicate);
}

/**
 * The call's own instruction and the whole request. Which targets a pick reaches is read from the
 * instruction; whether the request names or selects any track at all is read from the whole request,
 * so another instruction's track never leaves this one's owner open to the selection.
 */
type EvidenceTexts = { scoped: string; whole: string };

/**
 * The track-owned objects the instruction can refer to: every object on a track it names, by whole
 * name or id in any phrasing ("the Vocals EQ", "the EQ of Vocals", "Vocals' EQ", "the EQ on Vocals"),
 * and on the selected track when it refers to it. Null when a dependency already fixes the owner, when
 * the selector also picks by something other than a name fragment, or when the whole request names and
 * selects no track, which leaves every owner open; once any instruction names one, an instruction
 * naming none reaches no owner ("Mute Keys. Bypass the EQ.").
 */
function readReachableOwnedIds(texts: EvidenceTexts, input: RequestReadingInput): ReadonlySet<string> | null {
    const { context, dependencyId } = input;
    if (dependencyId !== undefined || !picksByNameAlone(input.selectorTerms)) {
        return null;
    }
    if (
        readStatedIds(texts.whole, 'track', context).length === 0 &&
        !refersToSelectedTrack(texts.whole, context) &&
        !hasNumericTrackPositionSyntax(texts.whole)
    ) {
        return null;
    }
    if (hasNumericTrackPositionSyntax(texts.scoped)) {
        const numericTrackIds = [
            ...readStatedIds(texts.scoped, 'track', context),
            ...readNumericTrackPositionIds(texts.scoped, context),
        ];
        return new Set(numericTrackIds.flatMap((trackId) => getTrackOwnedObjectIds(trackId, context)));
    }
    const ownerTexts = readOwnerTexts(texts);
    const namedTrackIds = ownerTexts.flatMap((text) => readStatedIds(text, 'track', context));
    const selectsTrack = ownerTexts.some((text) => refersToSelectedTrack(text, context));
    const selectedTrackIds = selectsTrack && context.selectedTrackId !== null ? [context.selectedTrackId] : [];
    return new Set(
        [...namedTrackIds, ...selectedTrackIds].flatMap((trackId) => getTrackOwnedObjectIds(trackId, context))
    );
}

type MaskedRequest = { prompt: string; maskedPrompt: string; clauses: ReturnType<typeof getPromptClauses> };

function maskRequest(prompt: string, context: ProjectContext): MaskedRequest {
    const maskedPrompt = maskQuotedLabels(maskProjectReferences(prompt, context));
    return { prompt, maskedPrompt, clauses: getPromptClauses(prompt, maskedPrompt) };
}

/**
 * Where the instruction starting at `start` ends: past every following clause that continues it
 * rather than giving another instruction, up to the end of its sentence. "add a compressor to
 * Vocals and Bass" runs whole, "leave Keys alone and set Drums to 50%" stops at the second
 * instruction.
 */
function getInstructionEnd(request: MaskedRequest, start: number, catalog: GroundingCatalog): number {
    const sentenceEnd = /[;!?\n]|\.(?!\d)/u.exec(request.maskedPrompt.slice(start));
    const limit = sentenceEnd === null ? request.prompt.length : start + sentenceEnd.index;
    const nextInstruction = request.clauses.find(
        (clause) =>
            clause.start > start && clause.start < limit && resolveClauseActionIntent(clause.masked, catalog) !== null
    );
    return nextInstruction?.start ?? limit;
}

/** Every restriction of the whole request, from its restriction phrase to the end of its instruction. */
function getRestrictionRanges(request: MaskedRequest, catalog: GroundingCatalog): AgentReferenceTextRange[] {
    return findTrackControlRestrictionStarts(request.maskedPrompt).map((start) => ({
        start,
        end: getInstructionEnd(request, start, catalog),
    }));
}

/**
 * The text with the last occurrence of each written value blanked out: the value ("rename Kick to
 * Bass Drum") follows the target it is written to, and "rename Kick to Kick In" keeps the earlier
 * mention of the target.
 */
function maskWrittenValues(text: string, values: readonly string[], context: ProjectContext): string {
    const objectNames = getProjectObjectNames(context);
    return values.reduce((masked, value) => {
        const last = findAgentReferenceNameSpans(masked, value, STATED_NAME_FORMS, objectNames).at(-1);
        return last === undefined ? masked : blankRanges(masked, [last], ' ');
    }, text);
}

/** Keeps proven whole protections separate from conservative generic restriction matches. */
function getProtectedIds(
    input: RequestReadingInput,
    request: MaskedRequest,
    restrictionRanges: readonly AgentReferenceTextRange[]
): { protectedIds: ReadonlySet<string>; genericRestrictionIds: ReadonlySet<string> } {
    const protectedIds = new Set(input.compilerExcludedIds);
    let wholeObjects: ReturnType<typeof getApplicationProtectedObjects>;
    let consumed: AgentReferenceTextRange[];
    if (input.requestProtections !== undefined) {
        wholeObjects = input.requestProtections.facts.protectedUnchanged;
        consumed = input.requestProtections.resolvedTrackClauses;
    } else {
        const reading = readExplicitProtections(input.prompt, input.context);
        wholeObjects = [
            ...getApplicationProtectedObjects({ actions: [], context: input.context, prompt: input.prompt }),
            ...input.context.tracks
                .filter((track) => reading.protectedTrackIds.includes(track.id))
                .map(({ id, name }) => ({ id, name })),
        ];
        consumed = reading.resolvedTrackClauses;
    }
    for (const object of wholeObjects) {
        protectedIds.add(object.id);
        for (const ownedId of getTrackOwnedObjectIds(object.id, input.context)) {
            protectedIds.add(ownedId);
        }
    }
    // Whole owners are transferred before their source clauses are masked. Control facets remain
    // enforced after grounding against the actual mutation owners, never as blanket exclusions.
    const genericRestrictionIds = new Set<string>();
    const genericRestrictions = blankRanges(request.prompt, consumed, ' ');
    for (const range of restrictionRanges) {
        const restriction = genericRestrictions.slice(range.start, range.end);
        const { capability, context, dependencyId } = input;
        for (const id of readWithNamedOwners(readReferencedIds, restriction, capability, context, dependencyId)) {
            genericRestrictionIds.add(id);
        }
        // "leave Bass Verse unchanged" protects the clip, not every object on a track named Bass.
        const trackRestriction = blankRanges(
            restriction,
            readStatedNaming(restriction, capability, context, dependencyId).nameRanges,
            ' '
        );
        for (const trackId of readReferencedIds(trackRestriction, 'track', context)) {
            genericRestrictionIds.add(trackId);
            for (const ownedId of getTrackOwnedObjectIds(trackId, context)) {
                genericRestrictionIds.add(ownedId);
            }
        }
    }
    return { protectedIds, genericRestrictionIds };
}

/** Whether the text names a track by whole name, id or position. */
function namesTrack(text: string, context: ProjectContext): boolean {
    return (
        namesObjectByName(text, 'track', context) ||
        readTrackPosition(text) !== undefined ||
        hasNumericTrackPositionSyntax(text)
    );
}

/**
 * Whether the text states tracks in any form a selector picks them by: a whole name, id or position,
 * or a role, family or whole name word outside every object name and every given device name.
 */
function statesTracks(text: string, context: ProjectContext, deviceNames: readonly string[] = []): boolean {
    if (namesTrack(text, context)) {
        return true;
    }
    const masked = maskObjectNames(text, context);
    const deviceSpans = deviceNames.flatMap((name) => findAgentReferenceNameSpans(masked, name, STATED_NAME_FORMS, []));
    return namesTrackSelectorForm(blankRanges(masked, deviceSpans, ' '), context.tracks);
}

/**
 * The catalog names of the devices a call adds or acts with: each device type the batch writes ("add
 * a reverb"), and for a call on a device the type of every device in the project ("bypass the reverb").
 */
function listActedDeviceNames(input: RequestReadingInput): string[] {
    const actsOnDevice = TRACK_DEPENDENT_CAPABILITIES.has(input.capability);
    const projectTypes = new Set(input.context.tracks.flatMap((track) => track.devices.map((device) => device.type)));
    return (input.context.availableDeviceTypes ?? [])
        .filter((type) => input.valueTexts.includes(type.id) || (actsOnDevice && projectTypes.has(type.id)))
        .map((type) => type.name);
}

/** The whole request with its restrictions and the values the batch writes blanked. */
function getRequestText(
    input: RequestReadingInput,
    request: MaskedRequest,
    restrictionRanges: readonly AgentReferenceTextRange[]
): string {
    const unrestricted = blankRanges(request.prompt, restrictionRanges, ' ');
    return maskWrittenValues(unrestricted, input.valueTexts, input.context);
}

/**
 * The text the targets are read from: the whole request with its restrictions, the values the batch
 * writes and every other instruction naming its own tracks blanked, so a name stated only by another
 * instruction, to protect an object or as a new name is never read as picking a target.
 */
function getEvidenceText(input: RequestReadingInput, request: MaskedRequest, unwritten: string): string {
    if (input.instruction === undefined) {
        return unwritten;
    }
    const { context, catalog } = input;
    const instruction = extendInstruction(request, input.instruction, catalog);
    const deviceNames = listActedDeviceNames(input);
    return scopeToInstruction({
        text: unwritten,
        clauses: request.clauses,
        instruction,
        reader: {
            namesTracks: (text) => statesTracks(text, context),
            namesTracksBeforeReference: (text) => statesTracks(text, context, deviceNames),
            findBackReference: (text) =>
                findBackReference(text, maskObjectNames(text, context), (after) => statesTracks(after, context)),
            givesInstruction: (masked) => resolveClauseActionIntent(masked, catalog) !== null,
            extendInstruction: (clause) => extendInstruction(request, clause, catalog),
        },
    });
}

/**
 * The call's clause with every following clause that continues it rather than giving another
 * instruction: "add an EQ to Vocals and Keys" and "set Vocals volume to 75%, Drums to 60%" run whole.
 */
function extendInstruction(
    request: MaskedRequest,
    clause: AgentReferenceTextRange,
    catalog: GroundingCatalog
): AgentReferenceTextRange {
    const end = Math.max(clause.end, getInstructionEnd(request, clause.start, catalog));
    return { start: clause.start, end: extendOverListLines(request, end, catalog) };
}

/**
 * Past the lines a clause ending on a colon introduces ("Turn down these tracks by 3 dB:\n- Bass\n-
 * Drums"), up to the first line that gives an instruction of its own.
 */
function extendOverListLines(request: MaskedRequest, end: number, catalog: GroundingCatalog): number {
    if (!request.prompt.slice(0, end).trimEnd().endsWith(':')) {
        return end;
    }
    let listEnd = end;
    for (const line of request.maskedPrompt.slice(end).matchAll(/[^\n]+/gu)) {
        if (resolveClauseActionIntent(line[0], catalog) !== null) {
            break;
        }
        listEnd = end + line.index + line[0].length;
    }
    return listEnd;
}

/** The whole names, name fragments and owner tracks a selector picks its targets by. */
type NamePicks = { names: string[]; fragments: string[]; trackIds: string[] };

function getNamePicks(input: RequestReadingInput): NamePicks {
    const picks: NamePicks = { names: [], fragments: [], trackIds: [] };
    const terms = input.selectorTerms;
    // A literal target is not a selector pick; it is admitted as the compiler resolved it.
    if (terms === undefined || terms.targetArgument !== input.argument) {
        return picks;
    }
    if (terms.where?.name !== undefined) {
        picks.names.push(terms.where.name);
    }
    if (terms.where?.trackId !== undefined) {
        picks.trackIds.push(terms.where.trackId);
    }
    const predicates = [terms.match?.all, terms.match?.any].flatMap((list) => list ?? []);
    for (const predicate of predicates) {
        if ('nameIncludes' in predicate) {
            picks.fragments.push(predicate.nameIncludes);
        }
    }
    return picks;
}

/** The name a `nameIncludes` predicate reads for the object, as the compiler's candidates carry it. */
function getObjectName(id: string, context: ProjectContext): string | undefined {
    for (const track of context.tracks) {
        if (track.id === id) {
            return track.name;
        }
        const owned = [...track.clips, ...track.devices].find((object) => object.id === id);
        if (owned !== undefined) {
            return owned.name;
        }
    }
    const lane = context.automationLanes?.find((candidate) => candidate.id === id);
    if (lane !== undefined) {
        return lane.name;
    }
    return context.adjustmentLayers?.find((candidate) => candidate.id === id)?.name;
}

/**
 * Whether the object's name holds the fragment at the start of a word, as the request must state it:
 * the compiler's candidates match it anywhere, so "pad" also reaches Launchpad.
 */
function namesFragmentAsWord(id: string, fragment: string, context: ProjectContext): boolean {
    const name = getObjectName(id, context);
    return name === undefined || holdsFragmentAtWordStart(name, fragment);
}

/** Whether the range reaches past the inner range on either side while covering all of it. */
function extendsBeyond(range: AgentReferenceTextRange, inner: AgentReferenceTextRange): boolean {
    const covers = range.start <= inner.start && inner.end <= range.end;
    return covers && (range.start < inner.start || inner.end < range.end);
}

/**
 * Whether the text states the fragment for every target it picks: each target's name holds it at a
 * word start, the text states it as a word outside any longer name of another object, and a target a
 * track owns sits on a track the text names or selects, when it names or selects any.
 */
function statesFragment(
    { fragment, occurrences }: FragmentReading,
    evidence: EvidenceReading,
    input: CompiledTargetAuthorityInput
): boolean {
    const pickedIds = input.targetIds.filter((targetId) => {
        const name = getObjectName(targetId, input.context);
        return name === undefined || name.toLowerCase().includes(fragment.toLowerCase());
    });
    const { nameRanges, reachableIds } = evidence;
    return pickedIds.every(
        (targetId) =>
            namesFragmentAsWord(targetId, fragment, input.context) &&
            (reachableIds === null ||
                findObjectOwner(targetId, input.context) === undefined ||
                reachableIds.has(targetId)) &&
            occurrences.some((occurrence) =>
                nameRanges.every((nameRange) => nameRange.id === targetId || !extendsBeyond(nameRange, occurrence))
            )
    );
}

/** Whether the text states every whole name and fragment the selector picks its targets by. */
function statesNamePicks(picks: NamePicks, evidence: EvidenceReading, input: CompiledTargetAuthorityInput): boolean {
    if (picks.names.length > 0 && !input.targetIds.every((targetId) => evidence.statedIds.includes(targetId))) {
        return false;
    }
    return evidence.fragments.every((fragment) => statesFragment(fragment, evidence, input));
}

/**
 * Whether the request's selection reference is the object: "this track" or "the selected track"
 * through the direct route's selection reading, or "it" or "its" outside every object name for the
 * selected track.
 */
function selectsObject(text: string, objectId: string, capability: Capability, context: ProjectContext): boolean {
    if (objectId === context.selectedTrackId && mentionsSelectionPronoun(text, context)) {
        return true;
    }
    const result = resolveAgentReference({ prompt: text, assertedId: objectId, capability, context });
    return result.status === 'resolved' && result.evidence === 'selection';
}

/** Whether the text names an object of the capability by its literal id or whole name rather than through a selection. */
function namesObjectByName(text: string, capability: Capability, context: ProjectContext): boolean {
    return readStatedNaming(text, capability, context).ids.length > 0;
}

/**
 * Whether the request's selection reference stands for every target, which states any name the
 * selector picks them by; once the request names an object of that kind, it stands for nothing unless
 * the request lists it beside that name ("add an EQ to Vocals and this track").
 */
function selectsEveryTarget(evidence: EvidenceReading, input: CompiledTargetAuthorityInput): boolean {
    return (
        evidence.readsSelectionReference() &&
        input.targetIds.every((targetId) => selectsObject(evidence.text, targetId, input.capability, input.context))
    );
}

/** Whether the request names a track or refers to the selected one, which an owner-track pick must answer to. */
function refersToAnyTrack(text: string, context: ProjectContext): boolean {
    const selectedTrackId = context.selectedTrackId;
    return (
        namesTrack(text, context) ||
        (selectedTrackId !== null && selectsObject(text, selectedTrackId, 'track', context))
    );
}

/**
 * Whether the request states the owner track by its whole name or id, or selects it without naming a
 * track or in a list beside one it names ("bypass the EQ on Vocals and on this track").
 */
function statesTrack(text: string, trackId: string, context: ProjectContext): boolean {
    if (readStatedIds(text, 'track', context).includes(trackId)) {
        return true;
    }
    return readsSelectionReference(text, 'track', context) && selectsObject(text, trackId, 'track', context);
}

/**
 * The texts an instruction's owner track is read from for non-numeric position references (such as
 * ordinals like "the first track"), which the shared resolver does not bind, so its owner is also
 * read from the whole request, as it was before instructions were read apart.
 */
function readOwnerTexts(texts: EvidenceTexts): string[] {
    return readTrackPosition(texts.scoped) === undefined ? [texts.scoped] : [texts.scoped, texts.whole];
}

/** Whether the request states the owner track the instruction picks by. */
function statesOwnerTrack(texts: EvidenceTexts, trackId: string, context: ProjectContext): boolean {
    if (hasNumericTrackPositionSyntax(texts.scoped)) {
        return (
            readStatedIds(texts.scoped, 'track', context).includes(trackId) ||
            readNumericTrackPositionIds(texts.scoped, context).includes(trackId)
        );
    }
    return readOwnerTexts(texts).some((text) => statesTrack(text, trackId, context));
}

/** A name fragment a selector picks by, and every place the text states it as a whole word. */
type FragmentReading = { fragment: string; occurrences: readonly AgentReferenceTextRange[] };

/** What the request states for a selector's picks, whichever targets they resolved to. */
type EvidenceReading = {
    text: string;
    /** The ids the text states by whole name, the objects on the tracks it names included; none without a whole-name pick. */
    statedIds: readonly string[];
    nameRanges: readonly AgentReferenceNamedRange[];
    reachableIds: ReadonlySet<string> | null;
    fragments: readonly FragmentReading[];
    statesTrackPicks: boolean;
    readsSelectionReference: () => boolean;
};

/** What the request says about a call's targets before they are known, read once per call terms. */
type RequestReading = {
    protectedIds: ReadonlySet<string>;
    genericRestrictionIds: ReadonlySet<string>;
    picks: NamePicks;
    /** Read only for a call that must prove its selector's picks. */
    evidence: () => EvidenceReading;
    /** Per role family the selector picks by, how the instruction states it. */
    familyStatements: () => ReadonlyArray<{ pick: FamilyPick; statement: FamilyStatement }>;
};

function readEvidence(input: RequestReadingInput, picks: NamePicks, texts: EvidenceTexts): EvidenceReading {
    const { capability, context, dependencyId } = input;
    const objectNames = getProjectObjectNames(context);
    const text = texts.scoped;
    const namedIds =
        picks.names.length > 0 ? readWithNamedOwners(readStatedIds, text, capability, context, dependencyId) : [];
    const positionIds =
        picks.names.length > 0 && capability === 'track' ? readNumericTrackPositionIds(text, context) : [];
    return {
        text,
        statedIds: [...new Set([...namedIds, ...positionIds])],
        nameRanges: readStatedNaming(text, capability, context, dependencyId).nameRanges,
        reachableIds: readReachableOwnedIds(texts, input),
        fragments: picks.fragments.map((fragment) => ({
            fragment,
            occurrences: findAgentReferenceNameSpans(text, fragment, STATED_NAME_FORMS, objectNames),
        })),
        statesTrackPicks:
            picks.trackIds.every((trackId) => statesOwnerTrack(texts, trackId, context)) ||
            !refersToAnyTrack(texts.whole, context),
        readsSelectionReference: readOnce(() => readsSelectionReference(text, capability, context)),
    };
}

/** A role family a selector picks by; `everyTarget` when `match.all` holds it for every target. */
type FamilyPick = { family: SemanticCommandListRoleFamily; everyTarget: boolean };

/** The role families a selector picks its targets by. */
function getFamilyPicks(input: RequestReadingInput): FamilyPick[] {
    const terms = input.selectorTerms;
    if (terms === undefined || terms.targetArgument !== input.argument) {
        return [];
    }
    const readPicks = (predicates: SemanticCommandListMatch['all'], everyTarget: boolean): FamilyPick[] =>
        (predicates ?? []).flatMap((predicate) =>
            'roleFamily' in predicate ? [{ family: predicate.roleFamily, everyTarget }] : []
        );
    return [...readPicks(terms.match?.all, true), ...readPicks(terms.match?.any, false)];
}

/** The track itself, or the track that owns the object. */
function getOwnerTrack(id: string, context: ProjectContext): ProjectContextTrack | undefined {
    return context.tracks.find((track) => track.id === id) ?? findObjectOwner(id, context);
}

function holdsStatedRole(id: string, roles: ReadonlySet<string>, context: ProjectContext): boolean {
    const role = getOwnerTrack(id, context)?.canonicalRole?.role;
    return role !== undefined && roles.has(role);
}

function readRequest(input: RequestReadingInput): RequestReading {
    const request = maskRequest(input.prompt, input.context);
    const restrictionRanges = getRestrictionRanges(request, input.catalog);
    const picks = getNamePicks(input);
    const requestText = readOnce(() => getRequestText(input, request, restrictionRanges));
    const text = readOnce(() => getEvidenceText(input, request, requestText()));
    return {
        ...getProtectedIds(input, request, restrictionRanges),
        picks,
        evidence: readOnce(() => readEvidence(input, picks, { scoped: text(), whole: requestText() })),
        familyStatements: readOnce(() =>
            getFamilyPicks(input).map((pick) => ({
                pick,
                statement: readFamilyStatement(
                    {
                        scoped: maskObjectNames(text(), input.context),
                        whole: maskObjectNames(requestText(), input.context),
                    },
                    pick.family
                ),
            }))
        ),
    };
}

/**
 * The targets a family pick's predicate reaches: every one under `match.all`, those of the family
 * under `match.any`.
 */
function getReachedTargetIds(pick: FamilyPick, input: CompiledTargetAuthorityInput): readonly string[] {
    if (pick.everyTarget) {
        return input.targetIds;
    }
    return input.targetIds.filter((targetId) => {
        const owner = getOwnerTrack(targetId, input.context);
        return owner !== undefined && resolveRoleFamily(owner) === pick.family;
    });
}

/**
 * Whether the instruction states every family the selector picks by, and every target the family
 * reaches holds a role it states for a family it names only through narrower roles.
 */
function staysWithinStatedFamilies(input: CompiledTargetAuthorityInput, reading: RequestReading): boolean {
    return reading.familyStatements().every(({ pick, statement }) => {
        if (statement.kind === 'elsewhere') {
            return false;
        }
        return (
            statement.kind !== 'roles' ||
            getReachedTargetIds(pick, input).every((targetId) =>
                holdsStatedRole(targetId, statement.roles, input.context)
            )
        );
    });
}

function admitTargets(input: CompiledTargetAuthorityInput, reading: RequestReading): CompiledTargetAuthority {
    if (input.targetIds.some((targetId) => reading.protectedIds.has(targetId))) {
        return PROTECTED;
    }
    if (input.targetIds.some((targetId) => reading.genericRestrictionIds.has(targetId))) {
        return UNAUTHORIZED;
    }
    if (input.referenceResolved) {
        return ADMITTED;
    }
    if (!staysWithinStatedFamilies(input, reading)) {
        return UNAUTHORIZED;
    }
    const { picks } = reading;
    if (picks.names.length === 0 && picks.fragments.length === 0 && picks.trackIds.length === 0) {
        return ADMITTED;
    }
    const evidence = reading.evidence();
    const statesSelectorNames = statesNamePicks(picks, evidence, input) || selectsEveryTarget(evidence, input);
    return statesSelectorNames && evidence.statesTrackPicks ? ADMITTED : UNAUTHORIZED;
}

/** Whether two calls' terms read the request alike: only their targets differ. */
function readsAlike(left: CompiledTargetCallTerms, right: CompiledTargetCallTerms): boolean {
    return (
        left.context === right.context &&
        left.selectorTerms === right.selectorTerms &&
        left.argument === right.argument &&
        left.capability === right.capability &&
        left.dependencyId === right.dependencyId &&
        left.instruction?.start === right.instruction?.start &&
        left.instruction?.end === right.instruction?.end
    );
}

/**
 * The compiled target authority for one batch. Every call of a compiled set reads the same request
 * against the same project, and only the targets it asks about differ, so the reading is taken once
 * per call terms and each call's targets are checked against it.
 */
export function createCompiledTargetAdmission(batch: CompiledTargetBatchTerms): CompiledTargetAdmission {
    const readings: Array<{ terms: CompiledTargetCallTerms; reading: RequestReading }> = [];
    const readingFor = (call: CompiledTargetCallTerms): RequestReading => {
        const cached = readings.find(({ terms }) => readsAlike(terms, call));
        if (cached !== undefined) {
            return cached.reading;
        }
        const reading = readRequest({ ...batch, ...call });
        readings.push({ terms: call, reading });
        return reading;
    };
    return (call) => admitTargets({ ...batch, ...call }, readingFor(call));
}
