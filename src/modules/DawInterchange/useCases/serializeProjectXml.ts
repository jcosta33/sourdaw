import { getPluginById } from '#/modules/Arrangement/useCases';
import { clampFaderGain } from '#/utils/audioLevelLaw';
import { deduplicateTrackIds } from '#/utils/deduplicateTrackIds';
import { breakTrackParentCycles } from '#/utils/trackParentCycles';

import { dawProjectTrackColor } from './dawProjectColor';
import { DAW_PROJECT_XML_TAGS } from './dawProjectXmlTagNames';
import { type ProjectClip, type ProjectData, type ProjectMidiNote, type ProjectTrack } from './projectDataContract';

const {
    APPLICATION,
    ARRANGEMENT,
    AUDIO,
    CHANNEL,
    CLIP,
    CLIPS,
    DEVICE,
    DEVICES,
    ENABLED,
    FILE,
    LANES,
    MARKER,
    MARKERS,
    MUTE,
    NOTE,
    NOTES,
    PAN,
    PROJECT,
    REAL_POINT,
    STRUCTURE,
    TARGET,
    TEMPO,
    TEMPO_AUTOMATION,
    TIME_SIGNATURE,
    TIME_SIGNATURE_AUTOMATION,
    TIME_SIGNATURE_POINT,
    TRACK,
    TRANSPORT,
    VOLUME,
} = DAW_PROJECT_XML_TAGS;

/**
 * Version written into the `<Application>` header of an exported project document.
 * It tracks the app version (the `__APP_VERSION__` Vite define is not
 * importable from module code), and the parser ignores the header, so bumping
 * it never breaks reading an older export.
 */
const DAWPROJECT_APPLICATION_VERSION = '0.1.0';

export type DawProjectAudioMetadata = {
    channels: number;
    sampleRate: number;
    duration: number;
};

export type SerializeProjectXmlInput = {
    project: ProjectData;
    audioPathByBufferId: Map<string, string>;
    audioMetadataByBufferId?: Map<string, DawProjectAudioMetadata>;
};

const VALID_DEVICE_ROLES = new Set(['instrument', 'noteFX', 'audioFX', 'analyzer']);

const XS_INT_MIN = -2_147_483_648;
const XS_INT_MAX = 2_147_483_647;

function escapeXml(value: string): string {
    return value
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&apos;');
}

function toNcName(raw: string, fallback: string): string {
    const sanitized = raw.replaceAll(/[^A-Za-z0-9._-]/g, '_');
    if (!sanitized || !/^[A-Za-z_]/.test(sanitized)) {
        return `id_${sanitized || fallback}`;
    }
    return sanitized;
}

function allocateUniqueXmlId(base: string, usedIds: Set<string>): string {
    if (!usedIds.has(base)) {
        usedIds.add(base);
        return base;
    }
    let suffix = 2;
    while (usedIds.has(`${base}_${String(suffix)}`)) {
        suffix += 1;
    }
    const candidate = `${base}_${String(suffix)}`;
    usedIds.add(candidate);
    return candidate;
}

function allocateTrackAndChannelXmlIds(tracks: ReadonlyArray<ProjectTrack>): {
    trackXmlIdByTrackId: Map<string, string>;
    channelXmlIdByTrackId: Map<string, string>;
} {
    const usedIds = new Set<string>();
    const trackXmlIdByTrackId = new Map<string, string>();
    const channelXmlIdByTrackId = new Map<string, string>();
    for (const track of tracks) {
        trackXmlIdByTrackId.set(track.id, allocateUniqueXmlId(toNcName(track.id, 'track'), usedIds));
    }
    for (const track of tracks) {
        const trackXmlId = trackXmlIdByTrackId.get(track.id) ?? 'track';
        channelXmlIdByTrackId.set(track.id, allocateUniqueXmlId(`${trackXmlId}-channel`, usedIds));
    }
    return { trackXmlIdByTrackId, channelXmlIdByTrackId };
}

function formatInt(value: number, fallback: number): string {
    if (!Number.isFinite(value)) {
        return String(fallback);
    }
    const rounded = Math.round(value);
    const clamped = Math.max(XS_INT_MIN, Math.min(XS_INT_MAX, rounded));
    return String(clamped);
}

function contentTypeForKind(kind: ProjectTrack['kind']): string {
    if (kind === 'audio') {
        return 'audio';
    }
    if (kind === 'midi') {
        return 'notes';
    }
    if (kind === 'master' || kind === 'bus') {
        return 'audio';
    }
    return 'tracks';
}

function channelRoleForKind(kind: ProjectTrack['kind']): 'master' | 'submix' | 'regular' {
    if (kind === 'master') {
        return 'master';
    }
    if (kind === 'bus') {
        return 'submix';
    }
    return 'regular';
}

function resolveDeviceRole(deviceType: string): string {
    const descriptor = getPluginById(deviceType);
    if (descriptor) {
        if (descriptor.category === 'instrument') {
            return 'instrument';
        }
        if (descriptor.category === 'analyzer') {
            return 'analyzer';
        }
        return 'audioFX';
    }
    if (VALID_DEVICE_ROLES.has(deviceType)) {
        return deviceType;
    }
    return 'audioFX';
}

function formatNumber(value: number): string {
    if (!Number.isFinite(value)) {
        return '0';
    }
    const rounded = Math.round(value * 1_000_000) / 1_000_000;
    return Number.isInteger(rounded) ? rounded.toFixed(0) : String(rounded);
}

function renderDevicesXml(devices: ProjectTrack['devices'], indent: string): string {
    if (devices.length === 0) {
        return '';
    }
    const lines: string[] = [];
    lines.push(`${indent}<${DEVICES}>`);
    for (const device of devices) {
        const deviceRole = resolveDeviceRole(device.type);
        const deviceName = device.name || device.type;
        const attrs = `deviceRole="${escapeXml(deviceRole)}" deviceName="${escapeXml(deviceName)}" deviceID="${escapeXml(device.type)}" name="${escapeXml(device.name)}"`;
        if (device.bypassed) {
            lines.push(`${indent}    <${DEVICE} ${attrs}>`);
            lines.push(`${indent}        <${ENABLED} value="false"/>`);
            lines.push(`${indent}    </${DEVICE}>`);
        } else {
            lines.push(`${indent}    <${DEVICE} ${attrs}/>`);
        }
    }
    lines.push(`${indent}</${DEVICES}>`);
    return lines.join('\n');
}

/**
 * `<Volume>` carries the track's linear amplitude, and the fader's range is
 * `[0, FADER_MAX_GAIN]` — so the export clamp is the fader law, not unity.
 * A unity clamp flattens every track carrying make-up gain down to unity on
 * the way out, silently and with no warning, so a round trip through
 * interchange loses up to 6 dB per track. Nothing in the interchange schema
 * requires a volume of at most 1; `mapToProjectData` reads the same range back.
 */
function renderChannelXml(track: ProjectTrack, channelXmlId: string, indent: string): string {
    const volume = clampFaderGain(track.gain);
    const pan = Math.max(-1, Math.min(1, track.pan));
    const normalizedPan = (pan + 1) / 2;
    const parts: string[] = [];
    parts.push(
        `${indent}<${CHANNEL} id="${escapeXml(channelXmlId)}" role="${channelRoleForKind(track.kind)}" solo="${String(track.soloed)}">`
    );
    const devicesXml = renderDevicesXml(track.devices, `${indent}    `);
    if (devicesXml) {
        parts.push(devicesXml);
    }
    parts.push(`${indent}    <${MUTE} value="${String(track.muted)}"/>`);
    parts.push(`${indent}    <${PAN} value="${formatNumber(normalizedPan)}" unit="normalized"/>`);
    parts.push(`${indent}    <${VOLUME} value="${formatNumber(volume)}" unit="linear"/>`);
    parts.push(`${indent}</${CHANNEL}>`);
    return parts.join('\n');
}

type TrackTreeNode = {
    track: ProjectTrack;
    children: TrackTreeNode[];
};

function buildTrackTree(tracks: ReadonlyArray<ProjectTrack>): TrackTreeNode[] {
    const nodes = new Map<string, TrackTreeNode>();
    for (const track of tracks) {
        nodes.set(track.id, { track, children: [] });
    }
    const roots: TrackTreeNode[] = [];
    for (const track of tracks) {
        const node = nodes.get(track.id);
        if (!node) {
            continue;
        }
        const parentNode = track.parentId ? nodes.get(track.parentId) : undefined;
        if (parentNode) {
            parentNode.children.push(node);
        } else {
            roots.push(node);
        }
    }
    return roots;
}

type RenderTrackNodeInput = {
    node: TrackTreeNode;
    trackXmlIdByTrackId: ReadonlyMap<string, string>;
    channelXmlIdByTrackId: ReadonlyMap<string, string>;
    indent: string;
    ancestors?: Set<TrackTreeNode>;
};

function renderTrackNode(input: RenderTrackNodeInput): string {
    const { node, trackXmlIdByTrackId, channelXmlIdByTrackId, indent, ancestors = new Set() } = input;
    if (ancestors.has(node)) {
        return '';
    }
    ancestors.add(node);
    try {
        const { track, children } = node;
        const trackXmlId = trackXmlIdByTrackId.get(track.id) ?? toNcName(track.id, 'track');
        const channelXmlId = channelXmlIdByTrackId.get(track.id) ?? `${trackXmlId}-channel`;
        const parts: string[] = [];
        parts.push(
            `${indent}<${TRACK} id="${escapeXml(trackXmlId)}" name="${escapeXml(track.name)}" contentType="${contentTypeForKind(track.kind)}" color="${escapeXml(dawProjectTrackColor.serialize(track.color))}">`
        );
        parts.push(renderChannelXml(track, channelXmlId, `${indent}    `));
        for (const child of children) {
            const childXml = renderTrackNode({
                node: child,
                trackXmlIdByTrackId,
                channelXmlIdByTrackId,
                indent: `${indent}    `,
                ancestors,
            });
            if (childXml) {
                parts.push(childXml);
            }
        }
        parts.push(`${indent}</${TRACK}>`);
        return parts.join('\n');
    } finally {
        ancestors.delete(node);
    }
}

function renderNotesXml(notes: ProjectMidiNote[], indent: string): string {
    if (notes.length === 0) {
        return `${indent}<${NOTES}/>`;
    }
    const lines: string[] = [];
    lines.push(`${indent}<${NOTES}>`);
    for (const note of notes) {
        const vel = Math.max(0, Math.min(1, note.velocity / 127));
        lines.push(
            `${indent}    <${NOTE} time="${formatNumber(note.startBeat)}" duration="${formatNumber(note.duration)}" channel="0" key="${formatInt(note.pitch, 60)}" vel="${formatNumber(vel)}"/>`
        );
    }
    lines.push(`${indent}</${NOTES}>`);
    return lines.join('\n');
}

type RenderClipXmlInput = {
    clip: ProjectClip;
    notesByClipId: Record<string, ProjectMidiNote[]>;
    audioPathByBufferId: Map<string, string>;
    audioMetadataByBufferId: Map<string, DawProjectAudioMetadata> | undefined;
    transportTempo: number;
    indent: string;
};

function resolveAudioClipAttributes(
    bufferId: string | undefined,
    clipDurationBeats: number,
    audioMetadataByBufferId: Map<string, DawProjectAudioMetadata> | undefined,
    transportTempo: number
): DawProjectAudioMetadata {
    const meta = bufferId ? audioMetadataByBufferId?.get(bufferId) : undefined;
    const channels = meta && Number.isFinite(meta.channels) ? Math.max(1, Math.round(meta.channels)) : 2;
    const sampleRate = meta && Number.isFinite(meta.sampleRate) ? Math.max(1, Math.round(meta.sampleRate)) : 44100;
    const safeTempo = Number.isFinite(transportTempo) && transportTempo > 0 ? transportTempo : 120;
    const duration =
        meta && Number.isFinite(meta.duration) ? Math.max(0, meta.duration) : (clipDurationBeats * 60) / safeTempo;
    return { channels, sampleRate, duration };
}

function renderClipXml(input: RenderClipXmlInput): string {
    const { clip, notesByClipId, audioPathByBufferId, audioMetadataByBufferId, transportTempo, indent } = input;
    const duration = Math.max(0, clip.endBeat - clip.startBeat);
    // `playStart` carries the content offset — where the clip starts reading
    // its media (a split right half, a left-trimmed clip). Written whenever it
    // differs from the default, negative included: a clip slipped left of its
    // media start. Omitted at 0, the DAWproject default, so offset-0 exports
    // stay byte-identical.
    const playStart = clip.type === 'audio' ? (clip.sampleStartBeat ?? 0) : (clip.midiOffsetBeats ?? 0);
    const playStartAttribute = playStart !== 0 ? ` playStart="${formatNumber(playStart)}"` : '';
    const header = `${indent}<${CLIP} time="${formatNumber(clip.startBeat)}" duration="${formatNumber(duration)}"${playStartAttribute} name="${escapeXml(clip.name)}"`;
    if (clip.type === 'audio') {
        const path = clip.bufferId ? audioPathByBufferId.get(clip.bufferId) : undefined;
        if (!path) {
            return `${header}/>`;
        }
        const audio = resolveAudioClipAttributes(clip.bufferId, duration, audioMetadataByBufferId, transportTempo);
        const lines: string[] = [];
        lines.push(`${header}>`);
        lines.push(
            `${indent}    <${AUDIO} channels="${String(audio.channels)}" sampleRate="${String(audio.sampleRate)}" duration="${formatNumber(audio.duration)}">`
        );
        lines.push(`${indent}        <${FILE} path="${escapeXml(path)}" external="false"/>`);
        lines.push(`${indent}    </${AUDIO}>`);
        lines.push(`${indent}</${CLIP}>`);
        return lines.join('\n');
    }

    const notes = clip.notes ?? notesByClipId[clip.id] ?? [];
    const lines: string[] = [];
    lines.push(`${header}>`);
    lines.push(renderNotesXml(notes, `${indent}    `));
    lines.push(`${indent}</${CLIP}>`);
    return lines.join('\n');
}

type RenderClipsLaneInput = {
    track: ProjectTrack;
    trackXmlId: string;
    notesByClipId: Record<string, ProjectMidiNote[]>;
    audioPathByBufferId: Map<string, string>;
    audioMetadataByBufferId: Map<string, DawProjectAudioMetadata> | undefined;
    transportTempo: number;
    indent: string;
};

function renderClipsLane(input: RenderClipsLaneInput): string {
    const { track, trackXmlId, notesByClipId, audioPathByBufferId, audioMetadataByBufferId, transportTempo, indent } =
        input;
    if (track.clips.length === 0) {
        return '';
    }
    const lines: string[] = [];
    lines.push(`${indent}<${CLIPS} track="${escapeXml(trackXmlId)}" timeUnit="beats">`);
    for (const clip of track.clips) {
        lines.push(
            renderClipXml({
                clip,
                notesByClipId,
                audioPathByBufferId,
                audioMetadataByBufferId,
                transportTempo,
                indent: `${indent}    `,
            })
        );
    }
    lines.push(`${indent}</${CLIPS}>`);
    return lines.join('\n');
}

function renderTempoAutomation(project: ProjectData, indent: string): string {
    const tempoChanges = project.tempoMap?.changes ?? [];
    const lines: string[] = [];
    lines.push(`${indent}<${TEMPO_AUTOMATION} timeUnit="beats" unit="bpm">`);
    lines.push(`${indent}    <${TARGET}/>`);
    if (tempoChanges.length === 0) {
        lines.push(`${indent}    <${REAL_POINT} time="0" value="${formatNumber(project.transport.tempo)}"/>`);
    } else {
        for (const change of tempoChanges) {
            // `interpolation="linear"` ramps into the next point; omitted is the
            // DAWproject default `hold`, an instant step.
            const interpolation = change.curve === 'linear' ? ' interpolation="linear"' : '';
            lines.push(
                `${indent}    <${REAL_POINT} time="${formatNumber(change.beat)}" value="${formatNumber(change.tempo)}"${interpolation}/>`
            );
        }
    }
    lines.push(`${indent}</${TEMPO_AUTOMATION}>`);
    return lines.join('\n');
}

function renderTimeSignatureAutomation(project: ProjectData, indent: string): string {
    const changes = project.timeSignatureMap?.changes ?? [];
    const lines: string[] = [];
    lines.push(`${indent}<${TIME_SIGNATURE_AUTOMATION} timeUnit="beats">`);
    lines.push(`${indent}    <${TARGET}/>`);
    if (changes.length === 0) {
        lines.push(
            `${indent}    <${TIME_SIGNATURE_POINT} time="0" numerator="${formatInt(project.transport.timeSignatureNumerator, 4)}" denominator="${formatInt(project.transport.timeSignatureDenominator, 4)}"/>`
        );
    } else {
        for (const change of changes) {
            lines.push(
                `${indent}    <${TIME_SIGNATURE_POINT} time="${formatNumber(change.beat)}" numerator="${formatInt(change.numerator, 4)}" denominator="${formatInt(change.denominator, 4)}"/>`
            );
        }
    }
    lines.push(`${indent}</${TIME_SIGNATURE_AUTOMATION}>`);
    return lines.join('\n');
}

function renderMarkersXml(project: ProjectData, indent: string): string {
    if (project.markers.length === 0) {
        return '';
    }
    const lines: string[] = [];
    lines.push(`${indent}<${MARKERS} timeUnit="beats">`);
    for (const marker of project.markers) {
        lines.push(`${indent}    <${MARKER} time="${formatNumber(marker.beat)}" name="${escapeXml(marker.name)}"/>`);
    }
    lines.push(`${indent}</${MARKERS}>`);
    return lines.join('\n');
}

export function serializeProjectXml(input: SerializeProjectXmlInput): string {
    const { project, audioPathByBufferId, audioMetadataByBufferId } = input;
    const tracks = breakTrackParentCycles(deduplicateTrackIds(project.arrangement.tracks));
    const { trackXmlIdByTrackId, channelXmlIdByTrackId } = allocateTrackAndChannelXmlIds(tracks);
    const notesByClipId = project.midi.notesByClipId;

    const structureTree = buildTrackTree(tracks);
    const structureXml = structureTree
        .map((node) =>
            renderTrackNode({
                node,
                trackXmlIdByTrackId,
                channelXmlIdByTrackId,
                indent: '        ',
            })
        )
        .join('\n');

    const clipLaneBlocks: string[] = [];
    for (const track of tracks) {
        const trackXmlId = trackXmlIdByTrackId.get(track.id) ?? toNcName(track.id, 'track');
        const lane = renderClipsLane({
            track,
            trackXmlId,
            notesByClipId,
            audioPathByBufferId,
            audioMetadataByBufferId,
            transportTempo: project.transport.tempo,
            indent: '            ',
        });
        if (lane.length > 0) {
            clipLaneBlocks.push(lane);
        }
    }
    const clipsLanes = clipLaneBlocks.join('\n');

    const lanesXml = clipsLanes
        ? `        <${LANES} timeUnit="beats">\n${clipsLanes}\n        </${LANES}>`
        : `        <${LANES} timeUnit="beats"/>`;
    const markersXml = renderMarkersXml(project, '        ');
    const tempoAutomationXml = renderTempoAutomation(project, '        ');
    const timeSignatureAutomationXml = renderTimeSignatureAutomation(project, '        ');

    const arrangementChildren = [lanesXml, markersXml, tempoAutomationXml, timeSignatureAutomationXml]
        .filter((section) => section.length > 0)
        .join('\n');

    return `<?xml version="1.0" encoding="UTF-8"?>
<${PROJECT} version="1.0">
    <${APPLICATION} name="Sourdaw" version="${DAWPROJECT_APPLICATION_VERSION}"/>
    <${TRANSPORT}>
        <${TEMPO} value="${formatNumber(project.transport.tempo)}" unit="bpm"/>
        <${TIME_SIGNATURE} numerator="${formatInt(project.transport.timeSignatureNumerator, 4)}" denominator="${formatInt(project.transport.timeSignatureDenominator, 4)}"/>
    </${TRANSPORT}>
    <${STRUCTURE}>
${structureXml}
    </${STRUCTURE}>
    <${ARRANGEMENT}>
${arrangementChildren}
    </${ARRANGEMENT}>
</${PROJECT}>`;
}
