import { musicalContentBindingIsCurrent } from '#/modules/Project/useCases';

import { type CreativeRequestAuthority } from '../models/CreativeInterpretation';
import { type ProjectContext } from '../models/ProjectContext';
import { type ToolCallResult } from '../transformers/toolCallParser';

import { type MusicalReadProof } from './createMusicalReadPrerequisite';
import { getProjectContext } from './getProjectContext';

function hasSelectedWindows(proof: MusicalReadProof, clipId: string): boolean {
    const clipWindows = proof.windows.filter((window) => window.clipId === clipId);
    return clipWindows.length > 0 && clipWindows.every((window) => window.owners.length > 0);
}

function matchesAuthorityRevision(
    authority: CreativeRequestAuthority,
    proof: MusicalReadProof,
    revision: string
): boolean {
    return (
        authority.mode === 'edit' &&
        authority.revision === revision &&
        proof.binding.expectedRevision === revision &&
        (proof.authorityId === undefined || proof.authorityId === authority.authorityId)
    );
}

function readPermittedClipTarget(authority: CreativeRequestAuthority, clipId: string) {
    const target = authority.targets[0];
    if (
        authority.targets.length !== 1 ||
        target?.objectType !== 'clip' ||
        target.objectIds.length !== 1 ||
        target.objectIds[0] !== clipId ||
        !target.parentTrackId ||
        !['explicit-reference', 'contextual-selection'].includes(target.provenance) ||
        authority.prohibitions.some((prohibition) => {
            if (prohibition.kind === 'exclude-dimension') {
                return prohibition.dimension === 'midi-content';
            }
            return prohibition.objectId === clipId || prohibition.objectId === target.parentTrackId;
        })
    ) {
        return null;
    }
    return { trackId: target.parentTrackId };
}

function resolveClipTrackId(clipId: string, context?: ProjectContext): string | null {
    const tracks = context?.tracks ?? getProjectContext().tracks;
    const track = tracks.find((entry) => entry.clips.some((clip) => clip.id === clipId));
    return track?.id ?? null;
}

export function checkMidiNoteEditAuthority(input: {
    call: ToolCallResult;
    proof?: MusicalReadProof;
    authority?: CreativeRequestAuthority;
    context?: ProjectContext;
    revision: string | undefined;
}) {
    const { call, authority, proof, context, revision } = input;
    const clipId = call.arguments.clipId;
    if (
        !proof ||
        !revision ||
        proof.binding.expectedRevision !== revision ||
        !musicalContentBindingIsCurrent(proof.binding) ||
        typeof clipId !== 'string' ||
        !hasSelectedWindows(proof, clipId)
    ) {
        return null;
    }
    if (authority !== undefined) {
        if (
            !matchesAuthorityRevision(authority, proof, revision) ||
            !authority.editDimensions.includes('midi-content')
        ) {
            return null;
        }
        const target = readPermittedClipTarget(authority, clipId);
        if (!target) {
            return null;
        }
        return { clipId, trackId: target.trackId, authority, proof };
    }
    const trackId = resolveClipTrackId(clipId, context);
    if (trackId === null) {
        return null;
    }
    return { clipId, trackId, authority: undefined, proof };
}
