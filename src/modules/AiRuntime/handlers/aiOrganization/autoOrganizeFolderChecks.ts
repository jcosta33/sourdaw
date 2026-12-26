import { takeLaneStore, type Track } from '#/modules/Arrangement/stores';
import { automationStore, modulationStore } from '#/modules/Automation/stores';
import { getAllSidechainRoutes } from '#/modules/Routing/useCases';

import {
    type AiRuntimeAppAction,
    type AutoOrganizeFolderGuardSnapshot,
    type AutoOrganizeFolderRestoreSnapshot,
} from '../../events/aiRuntimeAppActions';

type AutoOrganizePayload = Extract<AiRuntimeAppAction, { type: 'autoOrganizeProject' }>['payload'];

function setsEqual(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
    if (left.size !== right.size) {
        return false;
    }
    for (const item of left) {
        if (!right.has(item)) {
            return false;
        }
    }
    return true;
}

function folderHasNoAddedContent(folder: Track): boolean {
    return (
        folder.devices.length === 0 &&
        folder.clips.length === 0 &&
        folder.midiFx.length === 0 &&
        folder.sends.length === 0 &&
        folder.alternatives.every((alternative) => alternative.clips.length === 0)
    );
}

function hasIncomingRouting(tracks: readonly Track[], folderId: string): boolean {
    return tracks.some(
        (track) =>
            track.id !== folderId &&
            (track.outputId === folderId ||
                track.midiOutputTrackId === folderId ||
                track.sends.some((send) => send.busId === folderId))
    );
}

function hasModulationReference(folderId: string): boolean {
    return (
        modulationStore.value?.modulators.some(
            (modulator) =>
                modulator.trackId === folderId ||
                modulator.mappings.some((mapping) => mapping.targetTrackId === folderId)
        ) === true
    );
}

function hasExternalFolderReferences(folderId: string): boolean {
    if (automationStore.value?.lanes.some((lane) => lane.trackId === folderId) === true) {
        return true;
    }
    if (takeLaneStore.value?.lanes.some((lane) => lane.trackId === folderId) === true) {
        return true;
    }
    if (hasModulationReference(folderId)) {
        return true;
    }
    return getAllSidechainRoutes().some(
        (route) => route.sourceTrackId === folderId || route.targetTrackId === folderId
    );
}

export function expectedFolderMatchesLive(
    tracks: readonly Track[],
    expected: AutoOrganizeFolderGuardSnapshot
): boolean {
    const folder = tracks.find((track) => track.id === expected.folderId);
    if (
        !folder ||
        folder.kind !== 'folder' ||
        folder.name !== expected.name ||
        folder.color !== expected.color ||
        folder.parentId !== expected.parentId ||
        JSON.stringify(folder) !== expected.trackJson ||
        !folderHasNoAddedContent(folder) ||
        hasIncomingRouting(tracks, expected.folderId) ||
        hasExternalFolderReferences(expected.folderId)
    ) {
        return false;
    }
    const liveChildIds = new Set(
        tracks.filter((track) => track.parentId === expected.folderId).map((track) => track.id)
    );
    return setsEqual(liveChildIds, new Set(expected.childIds));
}

function buildPostMutationTrackNodes(
    tracks: readonly Track[],
    payload: AutoOrganizePayload,
    parseRestoreFolder: (snapshot: AutoOrganizeFolderRestoreSnapshot) => Track | null
): { nodes: Map<string, { kind: Track['kind']; parentId: string | null }>; affectedIds: Set<string> } | null {
    const nodes = new Map<string, { kind: Track['kind']; parentId: string | null }>();
    const affectedIds = new Set<string>();
    const removeSet = new Set(payload.removeFolderIds ?? []);

    for (const track of tracks) {
        if (!removeSet.has(track.id)) {
            nodes.set(track.id, { kind: track.kind, parentId: track.parentId });
            if (track.parentId !== null && removeSet.has(track.parentId)) {
                affectedIds.add(track.id);
            }
        }
    }
    for (const snapshot of payload.restoreFolders ?? []) {
        const parsed = parseRestoreFolder(snapshot);
        if (!parsed) {
            return null;
        }
        nodes.set(parsed.id, { kind: parsed.kind, parentId: parsed.parentId });
        affectedIds.add(parsed.id);
    }
    for (const replacement of payload.replacementTracks ?? []) {
        const existing = nodes.get(replacement.trackId);
        if (!existing) {
            return null;
        }
        nodes.set(replacement.trackId, { kind: existing.kind, parentId: replacement.parentId });
        affectedIds.add(replacement.trackId);
    }
    return { nodes, affectedIds };
}

function hasValidParentChain(
    startId: string,
    nodes: ReadonlyMap<string, { kind: Track['kind']; parentId: string | null }>
): boolean {
    const visited = new Set<string>([startId]);
    let currentParentId = nodes.get(startId)?.parentId ?? null;
    while (currentParentId !== null) {
        if (visited.has(currentParentId)) {
            return false;
        }
        const parent = nodes.get(currentParentId);
        if (!parent || parent.kind !== 'folder') {
            return false;
        }
        visited.add(currentParentId);
        currentParentId = parent.parentId;
    }
    return true;
}

export function arePostMutationParentsAcyclic(
    tracks: readonly Track[],
    payload: AutoOrganizePayload,
    parseRestoreFolder: (snapshot: AutoOrganizeFolderRestoreSnapshot) => Track | null
): boolean {
    const graph = buildPostMutationTrackNodes(tracks, payload, parseRestoreFolder);
    if (!graph) {
        return false;
    }
    for (const trackId of graph.affectedIds) {
        if (!hasValidParentChain(trackId, graph.nodes)) {
            return false;
        }
    }
    return true;
}
