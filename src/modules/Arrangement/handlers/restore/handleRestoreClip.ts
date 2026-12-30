import { hasForeignPendingProjectWrites } from '#/modules/CrdtDocument/useCases';
import { getMidiStoreState, restoreMidiClipData } from '#/modules/MIDI/useCases';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { collectClipSplitIdentityIds } from '../../services/collectClipSplitIdentityIds';
import { clipSatelliteEntriesMatchSnapshot } from '../../stores/clipSatelliteState';
import { clipAutomationLaneTransitionMatchesStore } from '../../useCases/clip/clipAutomationLaneTransitionMatchesStore';
import { captureRestoreClipCommitValidation } from '../../useCases/clipEditing/captureRestoreClipCommitValidation';
import { type ClipFieldReplayContext } from '../../useCases/clipEditing/projectClipFields';
import { projectClipReplayPrefix } from '../../useCases/clipEditing/projectClipReplayPrefix';
import { readClipSplitIdentityIds } from '../../useCases/clipEditing/readClipSplitIdentityIds';
import { resolveClipRestoreInsertionIndex } from '../../useCases/clipEditing/resolveClipRestoreInsertionIndex';
import { resolveTrackIdsThroughActions } from '../../useCases/clipEditing/resolveTrackIdsThroughActions';
import { restoreTakesForClip } from '../../useCases/comping/restoreTakesForClip';
import { retiredTakeLaneOwnersMatchStore } from '../../useCases/comping/retiredTakeLaneOwnersMatchStore';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { rippleDeleteShiftStateMatchesStore } from '../../useCases/rippleDelete/rippleDeleteShiftStateMatchesStore';
import { undoRippleDelete } from '../../useCases/rippleDelete/undoRippleDelete';
import { updateTrack } from '../../useCases/updateTrack';
import { isRestoreClipSessionPayload } from '../clip/validateClipEditSessionEntries';

/**
 * Inverse-action handler for `removeClip`. Replays snapshot data carried in the
 * action payload — does not compute state itself.
 *
 * `undoable: false` — invoked only by undo machinery; must not create new undo entries.
 */

type RestoreClipAction = Extract<AppAction, { type: 'restoreClip' }>;

function priorActionRetiresClipId(prior: AppAction, clipId: string): boolean {
    return (
        ((prior.type === 'removeClip' || prior.type === 'discardDuplicatedClip') && prior.payload.clipId === clipId) ||
        (prior.type === 'restoreClipSplitState' &&
            prior.payload.rightClipId === clipId &&
            !prior.payload.replacement.rightClip)
    );
}

function clipMidiBucketsAreAbsent(clipId: string, priorActions: readonly AppAction[] = []): boolean {
    const midi = getMidiStoreState();
    let hasMidi = false;
    if (midi) {
        hasMidi =
            Object.hasOwn(midi.notesByClipId, clipId) ||
            Object.hasOwn(midi.ccByClipId, clipId) ||
            Object.hasOwn(midi.pitchBendByClipId, clipId);
    }
    for (const prior of priorActions) {
        if (priorActionRetiresClipId(prior, clipId)) {
            hasMidi = false;
        } else if (
            prior.type === 'restoreTrack' &&
            (Object.hasOwn(prior.payload.midiNotesByClipId, clipId) ||
                Object.hasOwn(prior.payload.midiCcByClipId, clipId) ||
                Object.hasOwn(prior.payload.midiPitchBendByClipId, clipId))
        ) {
            hasMidi = true;
        }
    }
    return !hasMidi;
}

function targetOwnersAreAbsent(
    action: RestoreClipAction,
    priorActions: readonly AppAction[],
    projected: NonNullable<ReturnType<typeof projectClipReplayPrefix>>
): boolean {
    const { clipId, ripplePlan } = action.payload;
    // These admitted predecessors retire every clip-owned bucket. Their
    // execution is still checked against live owners before this restore writes.
    let retiredByPrefix = false;
    let restoredSatellitesAfterRetire = false;
    for (const prior of priorActions) {
        if (priorActionRetiresClipId(prior, clipId)) {
            retiredByPrefix = true;
            restoredSatellitesAfterRetire = false;
        } else if (
            prior.type === 'restoreTrack' &&
            prior.payload.clipSatellites.some(
                (entry) => entry.clipId === clipId && (entry.gainEnvelope !== null || entry.warpState !== null)
            )
        ) {
            restoredSatellitesAfterRetire = true;
        }
    }
    return (
        clipMidiBucketsAreAbsent(clipId, priorActions) &&
        ((retiredByPrefix && !restoredSatellitesAfterRetire) ||
            clipSatelliteEntriesMatchSnapshot([{ clipId, gainEnvelope: null, warpState: null }], priorActions)) &&
        clipAutomationLaneTransitionMatchesStore([clipId], [], ripplePlan?.clipAutomationLanes ?? [], projected.lanes)
    );
}

function midiIdentityIdsAfterPrefix(priorActions: readonly AppAction[], completedPrefix: boolean): string[] {
    // The committed root can lag earlier writes in this open transaction.
    // The MIDI owner's read includes those writes, as well as peer rows.
    const midi = getMidiStoreState();
    if (!midi) {
        return [];
    }
    const retiredByPrefix = new Set<string>();
    if (!completedPrefix) {
        for (const prior of priorActions) {
            if (prior.type === 'discardDuplicatedClip' || prior.type === 'removeClip') {
                retiredByPrefix.add(prior.payload.clipId);
            }
            if (prior.type === 'restoreClipSplitState' && !prior.payload.replacement.rightClip) {
                retiredByPrefix.add(prior.payload.rightClipId);
            }
        }
    }
    if (retiredByPrefix.size === 0) {
        return collectClipSplitIdentityIds(midi);
    }
    return collectClipSplitIdentityIds({
        ...midi,
        notesByClipId: Object.fromEntries(
            Object.entries(midi.notesByClipId).filter(([id]) => !retiredByPrefix.has(id))
        ),
        ccByClipId: Object.fromEntries(Object.entries(midi.ccByClipId).filter(([id]) => !retiredByPrefix.has(id))),
        pitchBendByClipId: Object.fromEntries(
            Object.entries(midi.pitchBendByClipId).filter(([id]) => !retiredByPrefix.has(id))
        ),
    });
}

function addLocalSatelliteIdentities(
    entries: readonly {
        readonly gainEnvelope: { readonly points: readonly object[] } | null;
        readonly warpState: { readonly markers: readonly object[] } | null;
    }[],
    localIdentities: WeakSet<object>
): void {
    for (const entry of entries) {
        for (const point of entry.gainEnvelope?.points ?? []) {
            localIdentities.add(point);
        }
        for (const marker of entry.warpState?.markers ?? []) {
            localIdentities.add(marker);
        }
    }
}

function capturedMidiIdentitiesAreAvailable(
    action: RestoreClipAction,
    priorActions: readonly AppAction[] = [],
    completedPrefix = false,
    replayContext?: ClipFieldReplayContext
): boolean {
    const capturedIds = collectClipSplitIdentityIds([
        action.payload.midiNotesSnapshot,
        action.payload.midiCcSnapshot,
        action.payload.midiPitchBendSnapshot,
    ]);
    if (capturedIds.length === 0) {
        return true;
    }
    const prefix = projectClipReplayPrefix(completedPrefix ? [] : priorActions, undefined, replayContext);
    if (!prefix) {
        return false;
    }
    const occupied = readClipSplitIdentityIds(
        prefix.lanes,
        prefix.clips.map((owner) => owner.clip),
        priorActions
    );
    for (const id of midiIdentityIdsAfterPrefix(priorActions, completedPrefix)) {
        occupied.add(id);
    }
    if (!completedPrefix) {
        for (const prior of priorActions) {
            if (prior.type !== 'restoreClip' && prior.type !== 'restoreTrack') {
                continue;
            }
            // Preflight must reserve earlier restored material before any member
            // writes. Only canonical gain points and warp markers belong to a clip-local namespace.
            const localIdentities = new WeakSet<object>();
            if (prior.type === 'restoreClip') {
                addLocalSatelliteIdentities(prior.payload.ripplePlan?.clipSatellites ?? [], localIdentities);
            } else {
                addLocalSatelliteIdentities(prior.payload.clipSatellites, localIdentities);
            }
            for (const id of collectClipSplitIdentityIds(prior.payload, localIdentities)) {
                occupied.add(id);
            }
        }
    }
    return capturedIds.every((id) => !occupied.has(id));
}

function restoredTargetExistsAndPlacementMatches(
    action: RestoreClipAction,
    projected: NonNullable<ReturnType<typeof projectClipReplayPrefix>>,
    liveTracks: readonly { readonly id: string; readonly frozen?: boolean }[],
    projectedPriorActions: readonly AppAction[]
): boolean {
    let targetPresentAndWritable: boolean;
    if (projected.tracks) {
        const targetTrack = projected.tracks.find((track) => track.id === action.payload.trackId);
        targetPresentAndWritable = targetTrack !== undefined && targetTrack.frozen !== true;
    } else {
        const resolvedTrackIds = resolveTrackIdsThroughActions(liveTracks, projectedPriorActions);
        targetPresentAndWritable =
            resolvedTrackIds.includes(action.payload.trackId) &&
            liveTracks.find((track) => track.id === action.payload.trackId)?.frozen !== true;
    }
    return (
        targetPresentAndWritable &&
        !projected.clips.some((owner) => owner.clip.id === action.payload.clipId) &&
        resolveClipRestoreInsertionIndex(
            projected.clips
                .filter((owner) => owner.owningTrackId === action.payload.trackId)
                .map((owner) => owner.clip),
            action.payload
        ) !== null
    );
}

function restoreStateMatches(
    action: RestoreClipAction,
    context?: HandlerValidationContext,
    completedPrefix = false
): boolean {
    // Projected absence cannot authorize a restore while another owner has
    // unpublished root writes; that projection may hide committed peer data.
    if (hasForeignPendingProjectWrites()) {
        return false;
    }
    // The restore inserts `clipSnapshot` as-is, so it assumes the owning track
    // is present and the removed clip is absent from every track. A peer may
    // recreate the same identity under another owner after removal.
    const tracks = getTrackStoreState()?.tracks ?? [];
    const priorActions = context?.actions.slice(0, context.actionIndex);
    const projectedPriorActions = completedPrefix ? [] : (priorActions ?? []);
    const projected = projectClipReplayPrefix(projectedPriorActions, undefined, context);
    if (
        !projected ||
        !restoredTargetExistsAndPlacementMatches(action, projected, tracks, projectedPriorActions) ||
        !capturedMidiIdentitiesAreAvailable(action, priorActions, completedPrefix, context) ||
        !retiredTakeLaneOwnersMatchStore(action.payload.retiredTakeLanes ?? [], projectedPriorActions) ||
        !rippleDeleteShiftStateMatchesStore({
            trackId: action.payload.trackId,
            shiftedClips: action.payload.ripplePlan?.shiftedClips ?? [],
            restoredLanes: action.payload.ripplePlan?.clipAutomationLanes ?? [],
            priorActions: projectedPriorActions,
            replayContext: context,
        })
    ) {
        return false;
    }
    // Removal retires these target-owned records. A later owner is a conflict,
    // even when the capture was empty; peer records under other ids stay free.
    return targetOwnersAreAbsent(action, projectedPriorActions, projected);
}

function liveRestoreInsertionIndex(payload: RestoreClipAction['payload']): number | null {
    const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === payload.trackId);
    if (!track || track.frozen === true) {
        return null;
    }
    return resolveClipRestoreInsertionIndex(track.clips, payload);
}

/**
 * Batch members of this handler must be mutually independent — no shared clip
 * target, no track removal, and no later track restore on the owning track —
 * because sequential execution after a pre-state preflight cannot otherwise see
 * a target another member consumes: a second restore of the same clip would
 * re-append a duplicate clip id, while an earlier `restoreTrack` supplies the
 * track this clip restores onto.
 */
function batchMembersAreIndependent(action: RestoreClipAction, context: HandlerValidationContext): boolean {
    const otherMembers = context.actions.filter((_, index) => index !== context.actionIndex);
    if (otherMembers.length === 0) {
        return true;
    }
    const sharesClipTarget = otherMembers.some(
        (member) =>
            (member.type === 'removeClip' || member.type === 'restoreClip') &&
            member.payload.clipId === action.payload.clipId
    );
    if (sharesClipTarget) {
        return false;
    }
    return !context.actions.some(
        (member, index) =>
            index !== context.actionIndex &&
            ((member.type === 'removeTrack' && member.payload.trackId === action.payload.trackId) ||
                (member.type === 'restoreTrack' &&
                    index > context.actionIndex &&
                    member.payload.trackId === action.payload.trackId))
    );
}

export const handleRestoreClip = createHandler<'restoreClip'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) =>
        isRestoreClipSessionPayload(action.payload) && Object.hasOwn(action.payload, 'retiredTakeLanes'),
    validateSessionActionArguments: isRestoreClipSessionPayload,
    // Grouped undo replays every inverse of the gesture as one batch; this
    // preflight keeps that batch honest. Single-entry undo never calls validate.
    validate: (action, context) =>
        isRestoreClipSessionPayload(action.payload) &&
        Object.hasOwn(action.payload, 'retiredTakeLanes') &&
        restoreStateMatches(action, context) &&
        batchMembersAreIndependent(action, context),
    execute: (alpha, context) => {
        if (
            !isRestoreClipSessionPayload(alpha.payload) ||
            !Object.hasOwn(alpha.payload, 'retiredTakeLanes') ||
            !restoreStateMatches(alpha, context, true)
        ) {
            return { status: 'conflict' };
        }
        const clipIndex = liveRestoreInsertionIndex(alpha.payload);
        if (clipIndex === null) {
            return { status: 'conflict' };
        }
        const proof = captureRestoreClipCommitValidation(alpha);
        try {
            const {
                clipId,
                trackId,
                clipSnapshot,
                ripplePlan,
                midiNotesSnapshot,
                midiCcSnapshot,
                midiPitchBendSnapshot,
                retiredTakeLanes,
            } = alpha.payload;

            if (ripplePlan) {
                const input: Parameters<typeof undoRippleDelete>[0] = {
                    trackId,
                    removedClips: ripplePlan.removedClips,
                    shiftedClips: ripplePlan.shiftedClips,
                    clipSatellites: ripplePlan.clipSatellites,
                    clipAutomationLanes: ripplePlan.clipAutomationLanes,
                    retiredTakeLanes,
                };
                if (alpha.payload.clipIndex !== undefined) {
                    input.clipIndex = clipIndex;
                }
                undoRippleDelete(input);
            } else {
                updateTrack(trackId, (time) => {
                    const insertionIndex = resolveClipRestoreInsertionIndex(time.clips, alpha.payload);
                    if (insertionIndex === null) {
                        throw new Error('Clip restore placement changed before publication');
                    }
                    const clips = [...time.clips];
                    clips.splice(insertionIndex, 0, clipSnapshot);
                    return { ...time, clips };
                });
                restoreTakesForClip(retiredTakeLanes ?? []);
            }

            restoreMidiClipData({
                clipId,
                notesSnapshot: midiNotesSnapshot,
                controlChangeSnapshot: midiCcSnapshot,
                pitchBendSnapshot: midiPitchBendSnapshot,
            });
            if (proof && !proof.captureWrittenState()) {
                proof.validation.release();
                return { status: 'conflict' };
            }
            return { status: 'written', commitValidation: proof?.validation };
        } catch (error) {
            proof?.validation.release();
            throw error;
        }
    },
    describe: () => ({ label: 'Restore clip' }),
    undoable: false,
});
