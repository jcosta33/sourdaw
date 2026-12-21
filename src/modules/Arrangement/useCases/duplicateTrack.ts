import { findWithheldDeviceType } from '#/infra/release/deviceReleaseAdmission';
import { duplicateClipAutomationBatch } from '#/modules/Automation/useCases';
import { duplicateMidiClipData } from '#/modules/MIDI/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { applyDuplicatedTrackFields } from '../models/DuplicatedTrackFields';
import { hasRepeatedEntityId, projectUsesEntityId } from '../models/ProjectEntityIds';
import { type Clip, type Track } from '../models/Track';
import { getAlternativeClips } from '../models/TrackAlternativeClips';
import { trackEntityIds } from '../models/TrackUsesEntityId';
import { getTrackById } from '../repositories/track/getTrackById';
import { getTrackState } from '../repositories/track/getTrackState';
import { setTrackState } from '../repositories/track/setTrackState';
import { updateTrack } from '../repositories/track/updateTrack';

import { addTrack } from './addTrack';
import { copyDeviceStates } from './device/copyDeviceStates';
import { copyExternalInstanceId } from './device/copyExternalInstanceId';

type ClipCopy = { sourceClipId: string; targetClipId: string };
type AutomationClipCopy = ClipCopy & { targetTrackId: string };
type Rollback = () => void;
type DuplicateTrackOptions = {
    select?: boolean;
    targetTrackId?: string;
};

export function duplicateTrack(trackId: string, options: DuplicateTrackOptions = {}): Track | null {
    const source = getTrackById(trackId);
    if (!source || source.kind === 'master') {
        return null;
    }
    const withheldDeviceType = findWithheldDeviceType(source.devices);
    if (withheldDeviceType) {
        notifyUser(`Track contains withheld device "${withheldDeviceType}" and was not duplicated.`, 'warning');
        return null;
    }
    const arrangementSnapshot = getTrackState();
    if (!arrangementSnapshot) {
        return null;
    }
    const previousArrangement = arrangementSnapshot;

    if (options.targetTrackId !== undefined && projectUsesEntityId(arrangementSnapshot, options.targetTrackId)) {
        return null;
    }

    const newTrackId = options.targetTrackId ?? `track-dup-${crypto.randomUUID()}`;
    const snapshotTrackRefs = new Set(previousArrangement.tracks);
    const midiClipCopies: ClipCopy[] = [];
    const automationClipCopies: AutomationClipCopy[] = [];

    // 1. Deep copy alternatives and collect satellite-state work.
    const newAlternatives = source.alternatives.map((alt) => {
        const newAltId = `alt-dup-${crypto.randomUUID()}`;
        const newClips: Clip[] = getAlternativeClips(source, alt).map((clip) => {
            const newClipId = `clip-dup-${crypto.randomUUID()}`;
            const copy = { sourceClipId: clip.id, targetClipId: newClipId };

            automationClipCopies.push({ ...copy, targetTrackId: newTrackId });
            if (clip.type === 'midi') {
                midiClipCopies.push(copy);
            }

            return {
                ...clip,
                id: newClipId,
                trackId: newTrackId,
            };
        });

        return {
            ...alt,
            id: newAltId,
            clips: newClips,
        };
    });

    // 2. Find new active alternative ID
    const sourceActiveIndex = source.alternatives.findIndex((alt) => alt.id === source.activeAlternativeId);
    const newActiveAlternativeId = newAlternatives[sourceActiveIndex]?.id ?? newAlternatives[0]?.id ?? '';

    const rollbacks: Rollback[] = [];
    function rollbackArrangement(): void {
        const current = getTrackState();
        if (!current) {
            return;
        }
        const tracks = current.tracks.filter((track) => track.id !== newTrackId || snapshotTrackRefs.has(track));
        const restoreSelection = current.selectedTrackId === newTrackId;
        if (tracks.length === current.tracks.length && !restoreSelection) {
            return;
        }
        setTrackState({
            ...current,
            tracks,
            selectedTrackId: restoreSelection ? previousArrangement.selectedTrackId : current.selectedTrackId,
        });
    }
    try {
        // 3. Add the track; the rollback removes it if completing its duplicate state fails.
        rollbacks.push(rollbackArrangement);
        const newTrack = addTrack({
            id: newTrackId,
            name: `${source.name} (copy)`,
            kind: source.kind,
            select: options.select,
        });

        if (!newTrack) {
            rollbacks.pop();
            rollbackArrangement();
            return null;
        }

        // 4. Update track with copied devices, MIDI FX, sends, and alternatives
        const copiedDevices = source.devices.map((data) => ({
            ...data,
            id: `dev-dup-${crypto.randomUUID()}`,
        }));
        const copiedMidiFx = source.midiFx.map((fx) => ({
            ...fx,
            id: `midifx-dup-${crypto.randomUUID()}`,
        }));
        const mintedIds = [
            ...newAlternatives.flatMap((alternative) => [alternative.id, ...alternative.clips.map((clip) => clip.id)]),
            ...copiedDevices.map((device) => device.id),
            ...copiedMidiFx.map((fx) => fx.id),
            ...trackEntityIds(newTrack),
        ];
        if (hasRepeatedEntityId(mintedIds) || mintedIds.some((id) => projectUsesEntityId(arrangementSnapshot, id))) {
            rollbacks.pop();
            rollbackArrangement();
            return null;
        }
        updateTrack(newTrack.id, (time) =>
            applyDuplicatedTrackFields(time, source, {
                devices: copiedDevices.map((data) => ({
                    ...data,
                    // A duplicated native plugin must not share the source's live host
                    // instance: it gets its own id, minted inside this write so undo and
                    // collaborators see it, while the copied externalStateChunk lets the
                    // instance activated after commit hydrate to the same sound (PH-3).
                    externalInstanceId: copyExternalInstanceId(data),
                })),
                midiFx: copiedMidiFx,
                alternatives: newAlternatives,
                activeAlternativeId: newActiveAlternativeId,
            })
        );

        // Device state a module keeps under the device id does not travel with the device row.
        copyDeviceStates(source.devices, copiedDevices, (rollback) => rollbacks.push(rollback));
        if (midiClipCopies.length > 0) {
            rollbacks.push(duplicateMidiClipData({ copies: midiClipCopies }));
        }
        rollbacks.push(duplicateClipAutomationBatch({ copies: automationClipCopies }));
        return newTrack;
    } catch (error) {
        for (let index = rollbacks.length - 1; index >= 0; index--) {
            const rollback = rollbacks[index];
            if (!rollback) {
                continue;
            }
            try {
                rollback();
            } catch {
                // Rollback is best-effort so the original owner failure remains authoritative.
            }
        }
        throw error;
    }
}
