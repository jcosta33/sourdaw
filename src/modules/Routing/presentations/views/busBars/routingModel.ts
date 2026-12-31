import { getHiddenTrackIds, getOutermostCollapsedFolderIds } from '#/modules/Arrangement/useCases';

import { type Track } from '../../../models/TrackViewTypes';

export type RoutingEnd = { kind: 'master' } | { kind: 'bus' | 'folder'; id: string };

export type MemberSend = { name: string; level: number; preFader: boolean };

/**
 * `members` are the line's tracks that send here, loudest first. `agreement` says whether every track of
 * the line sends alike, only some send but those alike, or the senders differ in level or tap point.
 */
export type RoutingSend = { level: number; agreement: 'all' | 'some' | 'differs'; members: MemberSend[] };

export type MemberOutput = { name: string; destination: string };

/** A vertical line: a track, a closed folder standing for its tracks, or a bus. */
export type RoutingLine = {
    kind: 'track' | 'bundle' | 'bus';
    track: Track;
    label: string;
    trackIds: string[];
    group: string | null;
    hidden: boolean;
    sends: ReadonlyMap<string, RoutingSend>;
    end: RoutingEnd;
    /** Where each track of a bundle goes, when they do not all go to one place; otherwise empty. */
    splitOutputs: MemberOutput[];
};

export type RoutingFolderRow = { track: Track; hidden: boolean; end: RoutingEnd };

export type RoutingModel = {
    columns: RoutingLine[];
    buses: RoutingLine[];
    folderRows: RoutingFolderRow[];
    master: Track | null;
};

type ProjectIndex = {
    tracksById: ReadonlyMap<string, Track>;
    closedFolderIds: ReadonlyMap<string, string>;
    hiddenIds: ReadonlySet<string>;
};

function resolveEnd(outputId: string, { tracksById }: ProjectIndex): RoutingEnd {
    const target = tracksById.get(outputId);
    if (target && (target.kind === 'bus' || target.kind === 'folder')) {
        return { kind: target.kind, id: target.id };
    }
    return { kind: 'master' };
}

function resolveFolderEnd(folder: Track, index: ProjectIndex): RoutingEnd {
    const end = resolveEnd(folder.outputId, index);
    if (end.kind === 'folder' && end.id === folder.id) {
        return { kind: 'master' };
    }
    return end;
}

function getGroup(track: Track, { tracksById }: ProjectIndex): string | null {
    let group = track.kind === 'folder' ? track.id : null;
    const visited = new Set<string>([track.id]);
    let parentId = track.parentId;

    while (parentId !== null && !visited.has(parentId)) {
        const parent = tracksById.get(parentId);
        if (!parent) {
            break;
        }
        group = parent.id;
        visited.add(parentId);
        parentId = parent.parentId;
    }

    return group;
}

function getActiveSends(track: Track): Map<string, { level: number; preFader: boolean }> {
    const active = track.sends.filter((send) => send.level > 0);
    return new Map(active.map((send) => [send.busId, send]));
}

function getMemberSends(members: Track[], busId: string): MemberSend[] {
    const sending: MemberSend[] = [];

    for (const member of members) {
        const send = getActiveSends(member).get(busId);
        if (send) {
            sending.push({ name: member.name, level: send.level, preFader: send.preFader });
        }
    }

    return sending.sort((first, second) => second.level - first.level);
}

function getAgreement(sending: MemberSend[], memberCount: number): RoutingSend['agreement'] {
    const [first] = sending;
    if (sending.some((send) => send.level !== first?.level || send.preFader !== first.preFader)) {
        return 'differs';
    }
    return sending.length < memberCount ? 'some' : 'all';
}

function bundleSends(members: Track[]): Map<string, RoutingSend> {
    const busIds = new Set(members.flatMap((member) => Array.from(getActiveSends(member).keys())));
    const bundled = new Map<string, RoutingSend>();

    for (const busId of busIds) {
        const sending = getMemberSends(members, busId);
        const level = Math.max(...sending.map((send) => send.level));
        bundled.set(busId, { level, agreement: getAgreement(sending, members.length), members: sending });
    }

    return bundled;
}

/** A track that outputs to its own closed folder ends where that folder's output goes. */
function leaveBundle(member: Track, folderId: string, index: ProjectIndex): string {
    let outputId = member.outputId;
    const visited = new Set<string>();

    while (!visited.has(outputId)) {
        const target = index.tracksById.get(outputId);
        const isInside = outputId === folderId || index.closedFolderIds.get(outputId) === folderId;
        if (!target || target.kind !== 'folder' || !isInside) {
            break;
        }
        visited.add(outputId);
        outputId = target.outputId;
    }

    return outputId;
}

function getEndName(end: RoutingEnd, { tracksById }: ProjectIndex): string {
    if (end.kind === 'master') {
        return 'Master';
    }
    return tracksById.get(end.id)?.name ?? 'Master';
}

function bundleLine(folder: Track, members: Track[], index: ProjectIndex): RoutingLine {
    const outputs = members.map((member) => ({
        name: member.name,
        end: resolveEnd(leaveBundle(member, folder.id, index), index),
    }));
    const distinct = new Map(outputs.map(({ end }) => [end.kind === 'master' ? end.kind : end.id, end]));
    const [shared] = distinct.values();
    const split = distinct.size > 1 ? outputs : [];

    return {
        kind: 'bundle',
        track: folder,
        label: `${folder.name}, ${String(members.length)}`,
        trackIds: [folder.id, ...members.map((member) => member.id)],
        group: getGroup(folder, index),
        hidden: index.hiddenIds.has(folder.id) || members.every((member) => index.hiddenIds.has(member.id)),
        sends: bundleSends(members),
        end: split.length > 0 || !shared ? { kind: 'master' } : shared,
        splitOutputs: split.map(({ name, end }) => ({ name, destination: getEndName(end, index) })),
    };
}

function singleLine(track: Track, kind: 'track' | 'bus', index: ProjectIndex): RoutingLine {
    const sends = new Map<string, RoutingSend>();
    for (const [busId, { level, preFader }] of getActiveSends(track)) {
        sends.set(busId, { level, agreement: 'all', members: [{ name: track.name, level, preFader }] });
    }

    return {
        kind,
        track,
        label: track.name,
        trackIds: [track.id],
        group: getGroup(track, index),
        hidden: index.hiddenIds.has(track.id),
        sends,
        end: resolveEnd(track.outputId, index),
        splitOutputs: [],
    };
}

function isSource(track: Track): boolean {
    return track.kind === 'audio' || track.kind === 'midi';
}

function buildColumns(tracks: readonly Track[], index: ProjectIndex): RoutingLine[] {
    const columns: RoutingLine[] = [];

    for (const track of tracks) {
        if (index.closedFolderIds.has(track.id)) {
            continue;
        }
        if (isSource(track)) {
            columns.push(singleLine(track, 'track', index));
            continue;
        }
        if (track.kind !== 'folder' || !track.collapsed) {
            continue;
        }
        const members = tracks.filter(
            (member) => isSource(member) && index.closedFolderIds.get(member.id) === track.id
        );
        if (members.length > 0) {
            columns.push(bundleLine(track, members, index));
        }
    }

    return columns;
}

function buildFolderRows(
    tracks: readonly Track[],
    lines: readonly RoutingLine[],
    index: ProjectIndex
): RoutingFolderRow[] {
    const folderIds = new Set<string>();

    for (const line of lines) {
        let end = line.end;
        while (end.kind === 'folder' && !folderIds.has(end.id)) {
            folderIds.add(end.id);
            const folder = index.tracksById.get(end.id);
            if (!folder) {
                break;
            }
            end = resolveFolderEnd(folder, index);
        }
    }

    const folders = tracks.filter((track) => folderIds.has(track.id));
    return folders.map((track) => ({
        track,
        hidden: index.hiddenIds.has(track.id),
        end: resolveFolderEnd(track, index),
    }));
}

export function buildRoutingModel(tracks: readonly Track[]): RoutingModel {
    const index: ProjectIndex = {
        tracksById: new Map(tracks.map((track) => [track.id, track])),
        closedFolderIds: getOutermostCollapsedFolderIds(tracks),
        hiddenIds: getHiddenTrackIds(tracks),
    };

    const columns = buildColumns(tracks, index);
    const busTracks = tracks.filter((track) => track.kind === 'bus');
    const buses = busTracks.map((track) => singleLine(track, 'bus', index));

    return {
        columns,
        buses,
        folderRows: buildFolderRows(tracks, [...columns, ...buses], index),
        master: tracks.find((track) => track.kind === 'master') ?? null,
    };
}
