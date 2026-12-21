import { type ProjectContext } from '../../models/ProjectContext';
import { type BoundRequestProtections, type ProposalProtectionFacts } from '../../models/ProposalGroundingBasis';
import { type LlmActionBridgeResult } from '../../transformers/llmActionBridge';
import { scanPromptQuotedText } from '../../transformers/promptParser/promptQuotedText';

import { clipProtectionReading } from './clipProtectionReading';
import { getExplicitClipProtection } from './getExplicitlyProtectedClips';
import { getUnresolvedClipProtectionMembers } from './getUnresolvedClipProtectionMembers';
import { proposalCommandShape } from './proposalCommandShape';
import { proposalProtection } from './proposalProtection';
import { protectionObjectForms } from './protectionObjectForms';
import { inertProtectionClauses, readExplicitProtections } from './readExplicitProtections';
import { unreadableProtection } from './readUnreadableProtection';
import { refinementRequestReading } from './refinementRequestReading';

/** What a request's protections are read from. */
type ProtectedRequest = {
    prompt: string;
    context: ProjectContext;
    /** True for a refinement's text, where the rest of the mix protects nothing. */
    refines?: boolean;
    midiNoteEditClipId?: string;
    midiToneProtectionPrompt?: string;
    protectionFacts?: ProposalProtectionFacts;
    requestProtections?: BoundRequestProtections;
};

type Actions = LlmActionBridgeResult['actions'];

/** The first protected whole object an action touches. */
function findObject(
    actions: Actions,
    protectedObjects: ReadonlyArray<{ id: string; name: string }>,
    context: ProjectContext
): { id: string; name: string } | null {
    for (const action of actions) {
        const payload: unknown = 'payload' in action ? action.payload : undefined;
        const payloadRecord =
            typeof payload === 'object' && payload !== null ? Object.fromEntries(Object.entries(payload)) : {};
        const touched = new Set(proposalCommandShape.touchedObjectIds(action.type, payloadRecord, context));
        const hit = protectedObjects.find((object) => touched.has(object.id));
        if (hit !== undefined) {
            return hit;
        }
    }
    return null;
}

/** The first track whose protected operations an action performs. */
function findControl(
    actions: Actions,
    controls: ReadonlyArray<{ trackId: string; actionTypes: readonly string[]; exceptActionTypes?: readonly string[] }>,
    context: ProjectContext
): { id: string; name: string } | null {
    return proposalProtection.findChange(
        actions,
        {
            protectedUnchanged: [],
            protectedControls: controls.map(({ trackId, actionTypes, exceptActionTypes }) => {
                const control: ProposalProtectionFacts['protectedControls'][number] = {
                    trackId,
                    operations: [...actionTypes],
                };
                if (exceptActionTypes !== undefined) {
                    control.exceptOperations = [...exceptActionTypes];
                }
                return control;
            }),
        },
        context
    );
}

/**
 * The clips a request's explicit protections and exclusions keep, whether every member resolved, and
 * the text that reading was taken from. The clauses the track reader classifies are blanked and the
 * request read again only when the whole request does not parse completely, since removing a following
 * track clause can extend an earlier exclusion: a resolved track clause, and a protection clause the
 * track reader reads as protecting nothing (`protectsNothing`) that names no clip, by the clip noun or by
 * a clip's name or close name ("keep the Kick level punchy"). The blanked text keeps every offset of the request.
 */
function readClips(
    input: ProtectedRequest,
    trackProtections: ReturnType<typeof readExplicitProtections>
): ReturnType<typeof getExplicitClipProtection> & { read: string } {
    const { context, midiNoteEditClipId } = input;
    const prompt = input.midiToneProtectionPrompt ?? input.prompt;
    const clipProtection = getExplicitClipProtection(prompt, context);
    if (clipProtection.complete) {
        return { ...clipProtection, read: prompt };
    }
    // MIDI may blank an otherwise unresolved tone clause only after validating its standing receipt.
    let blankedClauses = trackProtections.resolvedTrackClauses;
    if (midiNoteEditClipId === undefined) {
        const inertClauses = inertProtectionClauses
            .read(prompt, context, { readsRestOfMix: !input.refines })
            .filter(({ start, end }) => !clipProtectionReading.namesClip(prompt.slice(start, end), context));
        blankedClauses = [...blankedClauses, ...inertClauses];
    }
    const clipPrompt = blankedClauses.reduce(
        (text, { start, end }) => `${text.slice(0, start)}${' '.repeat(end - start)}${text.slice(end)}`,
        prompt
    );
    return { ...getExplicitClipProtection(clipPrompt, context), read: clipPrompt };
}

/**
 * The clip protection list members, read from `read`, that name nothing: no clip, track, device,
 * parameter or group the reference masking hides, nor the project's conventional routing, and written
 * as a name ("Omega" beside a missing clip, never "the loop"). A quoted member names an object only
 * when that object's name is its whole quoted text.
 */
function findUnnamedClipMembers(prompt: string, read: string, context: ProjectContext): string[] {
    const masked = scanPromptQuotedText(prompt).maskedText;
    const candidates = refinementRequestReading.candidates(context);
    return getUnresolvedClipProtectionMembers(read, context).flatMap((member) => {
        const tokens = protectionObjectForms.readTokens(prompt, masked, member);
        if (!protectionObjectForms.writesUnboundName(tokens)) {
            return [];
        }
        const quoted = tokens.some((token) => token.quoted);
        const named = quoted ? member.text.replaceAll(/^["'“”‘’]+|["'“”‘’]+$/gu, '') : member.text;
        const references = refinementRequestReading.references(named, candidates);
        const namesObject = quoted
            ? references.some((reference) => reference.start === 0 && reference.end === named.length)
            : references.length > 0;
        return namesObject ? [] : [named];
    });
}

/**
 * Why the grounded actions of an original request are refused, or `null` when they stand. An explicit
 * protection holding a concrete reference that binds to no object (a quoted or capitalized name nothing
 * carries, a position, a selection phrase with nothing selected) cannot be enforced, so a request holding
 * one grounds nothing: an incomplete protection is a rejection, never an empty permission set. A
 * protection that names a VCA group keeps its member tracks, and one that resolves through the selected
 * track keeps that track, or only the control it names. A refinement reads its protections in its own
 * closed grammar, which asks about any it cannot bind, and asks about a held-state clause the explicit
 * reader cannot read, as it refuses one here.
 */
function describeRefusal(input: ProtectedRequest, actions: Actions): string | null {
    if (actions.length === 0) {
        return null;
    }
    const { context } = input;
    if (input.requestProtections !== undefined) {
        const changed = proposalProtection.findChange(actions, input.requestProtections.facts, context);
        return changed === null ? null : `Request changes "${changed.name}", which a protection in it leaves alone`;
    }
    const protections = readExplicitProtections(input.prompt, context, { readsRestOfMix: !input.refines });
    const unreadable = unreadableProtection.describe(protections);
    if (unreadable !== null) {
        return unreadable;
    }
    // A protection binding any clip is a clip protection, so every member it lists must name an object.
    // Without clip evidence the track reader alone decides, since a bare name there may be a quality.
    const clipProtection = readClips(input, protections);
    const unnamedMembers =
        clipProtection.clips.length > 0 ? findUnnamedClipMembers(input.prompt, clipProtection.read, context) : [];
    if (unnamedMembers.length > 0) {
        const references = unnamedMembers.map((member) => `"${member}"`).join(', ');
        return `Protection names ${references}, which resolves to no track, clip, device or group, so the request is refused`;
    }
    const wholeTracks = context.tracks.filter((track) => protections.protectedTrackIds.includes(track.id));
    const recordedControls = (input.protectionFacts?.protectedControls ?? []).map(
        ({ trackId, operations, exceptOperations }) => ({
            trackId,
            actionTypes: operations,
            ...(exceptOperations === undefined ? {} : { exceptActionTypes: exceptOperations }),
        })
    );
    const changedTrack =
        findObject(
            actions,
            [...wholeTracks, ...clipProtection.clips, ...(input.protectionFacts?.protectedUnchanged ?? [])],
            context
        ) ?? findControl(actions, [...protections.protectedControls, ...recordedControls], context);
    return changedTrack === null
        ? null
        : `Request changes "${changedTrack.name}", which a protection in it leaves alone`;
}

/** What a request's protections say about the actions grounded from it. */
export const changedProtections = {
    describeRefusal,
    findControl,
    findObject,
    readClips,
} as const;
