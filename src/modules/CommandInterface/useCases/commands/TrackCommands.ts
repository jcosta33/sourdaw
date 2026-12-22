import { resolveEligibleClipWriteTarget, trackStore } from '#/modules/Arrangement/stores';
import { isAppActionCommittedError } from '#/modules/Command/useCases';
import { arrangementStore } from '#/modules/Project/stores';
import { captureProjectTransitionAuthority } from '#/modules/Project/useCases';
import { confirmUser } from '#/utils/Notification/confirmUser';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { promptUser } from '#/utils/Notification/promptUser';

import { executeCommandAction } from '../executeCommandAction';
import { type CallableCommandEntry } from '../searchCommandRegistry';
import { getSelectedTrackId } from '../selectionHelpers/getSelectedTrackId';
import { getSelectedTrackIds } from '../selectionHelpers/getSelectedTrackIds';

/** Track commands — add, duplicate, delete, rename, freeze, mute, solo, group, arm. */
export const trackCommands: CallableCommandEntry[] = [
    {
        id: 'add-audio-track',
        label: 'Add Audio Track',
        description: 'Create a new audio track',
        category: 'Track',
        shortcut: '⇧N',
        action: { type: 'addTrack', payload: { kind: 'audio' } },
    },
    {
        id: 'add-midi-track',
        label: 'Add MIDI Track',
        description: 'Create a new MIDI track',
        category: 'Track',
        shortcut: 'N',
        action: { type: 'addTrack', payload: { kind: 'midi' } },
    },
    {
        id: 'add-bus',
        label: 'Add Bus Track',
        description: 'Create a new bus track',
        category: 'Track',
        action: (onCommitted?: () => void) => {
            void executeCommandAction(onCommitted, { type: 'createBus', payload: { name: 'Bus' } });
        },
    },
    {
        id: 'add-folder',
        label: 'Create Folder',
        description: 'Create a track folder',
        category: 'Track',
        action: { type: 'createFolder', payload: { name: 'Folder' } },
    },
    {
        id: 'duplicate-track',
        label: 'Duplicate Track',
        description: 'Duplicate the selected track with all clips and devices',
        category: 'Track',
        shortcut: '⌘⇧D',
        action: (onCommitted?: () => void) => {
            const id = getSelectedTrackId();
            if (id) {
                void executeCommandAction(onCommitted, { type: 'duplicateTrack', payload: { trackId: id } });
            }
        },
    },
    {
        id: 'delete-track',
        label: 'Delete Track',
        description: 'Remove the selected track',
        category: 'Track',
        action: (onCommitted?: () => void) => {
            const id = getSelectedTrackId();
            if (id) {
                void executeCommandAction(onCommitted, { type: 'removeTrack', payload: { trackId: id } });
            }
        },
    },
    {
        id: 'rename-track',
        label: 'Rename Track',
        description: 'Rename the selected track',
        category: 'Track',
        action: (onCommitted?: () => void) => {
            const id = getSelectedTrackId();
            if (!id) {
                return;
            }
            const track = trackStore.value?.tracks.find((candidate) => candidate.id === id);
            void (async () => {
                const name = await promptUser({
                    title: 'Rename Track',
                    message: 'New track name',
                    initialValue: track?.name ?? '',
                    confirmLabel: 'Rename',
                });
                if (name) {
                    await executeCommandAction(onCommitted, { type: 'renameTrack', payload: { trackId: id, name } });
                }
            })();
        },
    },
    {
        id: 'freeze-track',
        label: 'Freeze Track',
        description: 'Freeze the selected track to save CPU',
        category: 'Track',
        action: (onCommitted?: () => void) => {
            const id = getSelectedTrackId();
            if (id) {
                void executeCommandAction(onCommitted, { type: 'freezeTrack', payload: { trackId: id } });
            }
        },
    },
    {
        id: 'unfreeze-track',
        label: 'Unfreeze Track',
        description: 'Unfreeze the selected track',
        category: 'Track',
        action: (onCommitted?: () => void) => {
            const id = getSelectedTrackId();
            if (id) {
                void executeCommandAction(onCommitted, { type: 'unfreezeTrack', payload: { trackId: id } });
            }
        },
    },
    {
        id: 'flatten-track',
        label: 'Flatten Track',
        description: 'Commit a frozen track to audio',
        category: 'Track',
        action: (onCommitted?: () => void) => {
            const trackId = getSelectedTrackId();
            if (!trackId) {
                return;
            }
            const projectAuthority = captureProjectTransitionAuthority();
            const arrangementId = arrangementStore.value?.activeArrangementId;
            const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
            const { frozenBufferId, freezeId, renderedAt } = track?.freezeState ?? {};
            if (!track || !frozenBufferId) {
                notifyUser('This frozen take is unavailable. Freeze the track again before flattening.', 'warning');
                return;
            }

            void (async () => {
                const confirmed = await confirmUser({
                    title: `Flatten "${track.name}"?`,
                    message:
                        'Flatten replaces the editable clips and devices with one rendered audio clip. Undo before leaving this project if you want the originals back.',
                    confirmLabel: 'Flatten',
                    cancelLabel: 'Cancel',
                    variant: 'danger',
                });
                if (!confirmed) {
                    return;
                }

                const admission = { declined: false };
                await executeCommandAction(
                    onCommitted,
                    { type: 'flattenTrack', payload: { trackId } },
                    {
                        shouldExecute: () => {
                            const current = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
                            const allowed =
                                projectAuthority.isCurrent() &&
                                arrangementId !== undefined &&
                                arrangementStore.value?.activeArrangementId === arrangementId &&
                                current?.frozen === true &&
                                current.freezeState.status === 'frozen' &&
                                current.freezeState.frozenBufferId === frozenBufferId &&
                                current.freezeState.freezeId === freezeId &&
                                current.freezeState.renderedAt === renderedAt &&
                                resolveEligibleClipWriteTarget({ trackId }).status === 'eligible';
                            if (!allowed) {
                                admission.declined = true;
                            }
                            return allowed;
                        },
                    }
                );
                if (admission.declined) {
                    notifyUser(
                        'The frozen track changed. Flatten was cancelled; check the track and try again.',
                        'warning'
                    );
                }
            })().catch((error: unknown) => {
                if (isAppActionCommittedError(error)) {
                    notifyUser(
                        'Flatten changed the project, but follow-up processing failed. Check the project before continuing.',
                        'error'
                    );
                    return;
                }
                notifyUser('Flatten could not finish. Check the track before trying again.', 'error');
            });
        },
    },
    {
        id: 'bounce-to-new-track',
        label: 'Bounce to New Track',
        description: 'Render the selected track to a new audio track',
        category: 'Track',
        action: (onCommitted?: () => void) => {
            const trackId = getSelectedTrackId();
            if (trackId) {
                void executeCommandAction(onCommitted, { type: 'bounceToNewTrack', payload: { trackId } });
            }
        },
    },
    {
        id: 'bounce-in-place',
        label: 'Bounce in Place',
        description: 'Render the selected track to audio in place',
        category: 'Track',
        action: (onCommitted?: () => void) => {
            const id = getSelectedTrackId();
            if (id) {
                void executeCommandAction(onCommitted, { type: 'bounceInPlace', payload: { trackId: id } });
            }
        },
    },
    {
        id: 'arm-track',
        label: 'Arm Track',
        description: 'Arm the selected track for recording',
        category: 'Track',
        action: (onCommitted?: () => void) => {
            const id = getSelectedTrackId();
            if (id) {
                void executeCommandAction(onCommitted, { type: 'armTrack', payload: { trackId: id, armed: true } });
            }
        },
    },
    {
        id: 'solo-track',
        label: 'Solo Track',
        description: 'Solo the selected track',
        category: 'Track',
        action: (onCommitted?: () => void) => {
            const id = getSelectedTrackId();
            if (id) {
                void executeCommandAction(onCommitted, { type: 'soloTrack', payload: { trackId: id, soloed: true } });
            }
        },
    },
    {
        id: 'mute-track',
        label: 'Mute Track',
        description: 'Mute the selected track',
        category: 'Track',
        action: (onCommitted?: () => void) => {
            const id = getSelectedTrackId();
            const track = trackStore.value?.tracks.find((candidate) => candidate.id === id);
            if (track) {
                void executeCommandAction(onCommitted, {
                    type: 'muteTrack',
                    payload: { trackId: track.id, muted: true, expectedMuted: track.muted },
                });
            }
        },
    },
    {
        id: 'group-tracks',
        label: 'Group Selected Tracks',
        description: 'Group selected tracks into a folder',
        category: 'Track',
        action: (onCommitted?: () => void) => {
            const trackIds = getSelectedTrackIds();
            if (trackIds.length > 0) {
                void executeCommandAction(onCommitted, {
                    type: 'groupTracks',
                    payload: { trackIds, name: 'Group' },
                });
            }
        },
    },
    {
        id: 'clear-solos',
        label: 'Clear All Solos',
        description: 'Unsolo all tracks',
        category: 'Track',
        shortcut: '⌥S',
        action: { type: 'clearSolos' },
    },
    {
        id: 'consolidate-all-tracks',
        label: 'Consolidate All Tracks',
        description: 'Bounce in place all audio and MIDI tracks',
        category: 'Track',
        action: { type: 'consolidateAllTracks' },
    },
    {
        id: 'ungroup-tracks',
        label: 'Ungroup Tracks',
        description: 'Ungroup tracks from their folder',
        category: 'Track',
        action: (onCommitted?: () => void) => {
            const id = getSelectedTrackId() ?? getSelectedTrackIds()[0] ?? null;
            if (!id) {
                return;
            }
            const tracks = trackStore.value?.tracks ?? [];
            const track = tracks.find((candidate) => candidate.id === id);
            if (!track) {
                return;
            }
            let parentFolder: (typeof tracks)[number] | undefined;
            if (track.parentId) {
                parentFolder = tracks.find(
                    (candidate) => candidate.id === track.parentId && candidate.kind === 'folder'
                );
            }
            const targetGroupId = track.kind === 'folder' ? track.id : (parentFolder?.id ?? track.groupId);
            if (targetGroupId) {
                void executeCommandAction(onCommitted, {
                    type: 'ungroupTracks',
                    payload: { groupId: targetGroupId },
                });
            }
        },
    },
];
