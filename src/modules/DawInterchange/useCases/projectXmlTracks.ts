import { dbToGain } from '#/utils/audioLevelLaw';

import { dawProjectTrackColor } from './dawProjectColor';
import { DAW_PROJECT_XML_TAGS } from './dawProjectXmlTagNames';
import { projectXmlWarnings, type ParseContext } from './projectXmlWarnings';

import type { DawProjectDeviceSource, DawProjectParsedTrack } from './dawProjectTypes';
import type { XmlQuery } from './xmlHelpers';

const { CHANNEL, DEVICES, MUTE, PAN, SOLO, TRACK, VOLUME } = DAW_PROJECT_XML_TAGS;

const DEFAULT_COLOR_PALETTE = ['#ef4444', '#f97316', '#eab308', '#22c55e', '#06b6d4', '#3b82f6', '#8b5cf6', '#ec4899'];

function pickFallbackColor(index: number): string {
    const color = DEFAULT_COLOR_PALETTE[index % DEFAULT_COLOR_PALETTE.length];
    if (color) {
        return color;
    }
    return '#ef4444';
}

function classifyExplicitTrackKind(track: XmlQuery): DawProjectParsedTrack['kind'] | null {
    const groupType = track.attr('type');
    const channelRole = track.child(CHANNEL)?.attr('role');
    if (groupType === 'masterChannel' || track.attr('master') === 'true' || channelRole === 'master') {
        return 'master';
    }
    if (groupType === 'bus' || channelRole === 'submix' || channelRole === 'effect') {
        return 'bus';
    }
    return null;
}

function classifyTrackKind(track: XmlQuery, context: ParseContext, trackName: string): DawProjectParsedTrack['kind'] {
    // An explicit channel role wins over `contentType`. A bus carries
    // contentType="audio" — that is what audio flows through it — so reading
    // contentType first classified every bus as a plain audio track and lost
    // the role on every round-trip (audit M-261).
    const explicitKind = classifyExplicitTrackKind(track);
    if (explicitKind !== null) {
        return explicitKind;
    }
    const role = track.attr('contentType') ?? '';
    const loweredRole = role.toLowerCase();
    if (loweredRole.includes('audio')) {
        return 'audio';
    }
    if (loweredRole.includes('notes') || loweredRole.includes('midi')) {
        return 'midi';
    }
    const hasChildTrack = track.children(TRACK).length > 0;
    if (hasChildTrack) {
        return 'folder';
    }
    const groupType = track.attr('type');
    if (groupType || role) {
        projectXmlWarnings.warn(context, track, {
            kind: 'unsupported-track-type',
            name: `${groupType ?? role}: ${trackName}`,
            owner: trackName,
            handling: 'substituted',
        });
    }
    return 'audio';
}

function hasDeviceSettings(device: XmlQuery): boolean {
    for (const child of device.children()) {
        if (child.element.tagName === 'Enabled') {
            if (!child.attrBool('value', true)) {
                return true;
            }
        } else if (child.element.tagName === 'Parameters') {
            if (child.children().length > 0) {
                return true;
            }
        } else {
            return true;
        }
    }
    return false;
}

function warnUnsupportedSends(channel: XmlQuery, context: ParseContext, trackName: string): void {
    for (const send of channel.child('Sends')?.children('Send') ?? []) {
        projectXmlWarnings.warn(context, send, {
            kind: 'unsupported-element',
            name: send.attr('name') ?? 'Send',
            owner: trackName,
        });
    }
}

function readChannelVolume(channel: XmlQuery): number {
    const volumeNode = channel.child(VOLUME);
    if (!volumeNode) {
        return 0.8;
    }
    if (volumeNode.attr('unit') === 'decibel') {
        const rawAttr = volumeNode.attr('value');
        if (rawAttr === null) {
            return 0.8;
        }
        const trimmed = rawAttr.trim().toLowerCase();
        if (trimmed === '') {
            return 0.8;
        }
        if (trimmed === '-inf' || trimmed === '-infinity') {
            return 0;
        }
        const parsed = Number(rawAttr);
        return Number.isFinite(parsed) ? dbToGain(parsed) : 0.8;
    }
    return volumeNode.attrNumber('value', 0.8);
}

function readChannelSolo(channel: XmlQuery): boolean {
    const soloAttr = channel.attr('solo');
    if (soloAttr !== null) {
        return channel.attrBool('solo', false);
    }
    return channel.child(SOLO)?.attrBool('value', false) ?? false;
}

function readChannelMixer(channel: XmlQuery): { volume: number; pan: number; mute: boolean; solo: boolean } {
    const volume = readChannelVolume(channel);
    const pan = channel.child(PAN)?.attrNumber('value', 0.5) ?? 0.5;
    const mute = channel.child(MUTE)?.attrBool('value', false) ?? false;
    const solo = readChannelSolo(channel);
    return { volume, pan, mute, solo };
}

function readDeviceRole(device: XmlQuery): string {
    const deviceId = device.attr('deviceID');
    if (deviceId?.toLowerCase().startsWith('builtin-')) {
        return deviceId;
    }
    return device.attr('deviceRole') ?? device.attr('role') ?? device.element.tagName;
}

function readDeviceSource(device: XmlQuery, context: ParseContext, deviceRole: string): DawProjectDeviceSource {
    return {
        name: device.attr('deviceName') ?? device.attr('name') ?? deviceRole,
        sourceType: device.element.tagName,
        sourceId: device.attr('id') ?? device.attr('deviceID') ?? undefined,
        sourceOrder: context.elementOrder.get(device.element) ?? -1,
        hasSettings: hasDeviceSettings(device),
    };
}

function readChannelDevices(
    channel: XmlQuery,
    context: ParseContext
): { deviceTypes: string[]; deviceSources: DawProjectDeviceSource[] } {
    const deviceTypes: string[] = [];
    const deviceSources: DawProjectDeviceSource[] = [];
    const devicesNode = channel.child(DEVICES);
    if (devicesNode) {
        for (const device of devicesNode.children()) {
            const deviceRole = readDeviceRole(device);
            deviceTypes.push(deviceRole.toLowerCase());
            deviceSources.push(readDeviceSource(device, context, deviceRole));
        }
    }
    return { deviceTypes, deviceSources };
}

function parseChannelInfo(
    channel: XmlQuery | null,
    context: ParseContext,
    trackName: string,
    kind: DawProjectParsedTrack['kind']
): {
    volume: number;
    pan: number;
    mute: boolean;
    solo: boolean;
    deviceTypes: string[];
    deviceSources: DawProjectDeviceSource[];
} {
    if (!channel) {
        return { volume: 0.8, pan: 0, mute: false, solo: false, deviceTypes: [], deviceSources: [] };
    }
    context.channels.push({ node: channel, owner: trackName, kind });
    warnUnsupportedSends(channel, context, trackName);
    const mixer = readChannelMixer(channel);
    const devices = readChannelDevices(channel, context);
    return {
        volume: mixer.volume,
        pan: mixer.pan * 2 - 1,
        mute: mixer.mute,
        solo: mixer.solo,
        deviceTypes: devices.deviceTypes,
        deviceSources: devices.deviceSources,
    };
}

function registerTrackChannel(track: XmlQuery, context: ParseContext, stableId: string, trackName: string): void {
    const channel = track.child(CHANNEL);
    const channelId = channel?.attr('id');
    if (channelId) {
        context.channelToTrackId.set(channelId, stableId);
        context.trackNames.set(channelId, trackName);
    }
}

function readTrackContentTypes(track: XmlQuery): string[] {
    return (track.attr('contentType') ?? '')
        .trim()
        .toLowerCase()
        .split(/[\s,]+/)
        .filter(Boolean);
}

function hasUnsupportedTrackContentTypes(contentTypes: readonly string[]): boolean {
    return (
        (contentTypes.includes('audio') && (contentTypes.includes('notes') || contentTypes.includes('midi'))) ||
        contentTypes.some((type) => type === 'video' || type === 'automation' || type === 'markers')
    );
}

function readTrackDetails(track: XmlQuery): string[] {
    const trackDetails: string[] = [];
    if (track.attr('comment')) {
        trackDetails.push('track comment');
    }
    if (track.attr('loaded') !== null && !track.attrBool('loaded', true)) {
        trackDetails.push('inactive track state');
    }
    if (hasUnsupportedTrackContentTypes(readTrackContentTypes(track))) {
        trackDetails.push('track content type');
    }
    return trackDetails;
}

function parseTrack(
    track: XmlQuery,
    parentId: string | null,
    index: number,
    context: ParseContext
): {
    track: DawProjectParsedTrack;
    children: XmlQuery[];
} {
    const xmlId = track.attr('id') ?? `track-${String(index)}`;
    const trackName = track.attr('name') ?? `Track ${String(index + 1)}`;
    const stableId = `track-${crypto.randomUUID()}`;
    context.trackIdMap.set(xmlId, stableId);
    context.trackNames.set(xmlId, trackName);
    registerTrackChannel(track, context, stableId, trackName);

    const kind = classifyTrackKind(track, context, trackName);
    const trackDetails = readTrackDetails(track);
    const colorInfo = dawProjectTrackColor.parse(track.attr('color'), pickFallbackColor(index));
    if (!colorInfo.supported) {
        trackDetails.push('track color');
    }
    if (trackDetails.length > 0) {
        projectXmlWarnings.warn(context, track, {
            kind: 'unsupported-element',
            name: trackName,
            owner: trackName,
            handling: 'partial',
            details: trackDetails,
        });
    }
    const channelInfo = parseChannelInfo(track.child(CHANNEL), context, trackName, kind);
    const color = colorInfo.color;

    const parsed: DawProjectParsedTrack = {
        id: stableId,
        name: trackName,
        kind,
        color,
        parentId,
        volume: channelInfo.volume,
        pan: channelInfo.pan,
        mute: channelInfo.mute,
        solo: channelInfo.solo,
        clips: [],
        deviceTypes: channelInfo.deviceTypes,
        deviceSources: channelInfo.deviceSources,
    };

    return { track: parsed, children: track.children(TRACK) };
}

function parseStructure(structure: XmlQuery, context: ParseContext): DawProjectParsedTrack[] {
    const flat: DawProjectParsedTrack[] = [];
    for (const channel of structure.children(CHANNEL)) {
        const name = channel.attr('name') ?? 'Channel';
        projectXmlWarnings.warn(context, channel, { kind: 'unsupported-element', name, owner: 'Structure' });
        projectXmlWarnings.warnNamedDescendants(context, channel, name);
    }

    type QueueEntry = { node: XmlQuery; parentId: string | null };
    const queue: QueueEntry[] = structure.children(TRACK).map((node) => ({ node, parentId: null }));

    let index = 0;
    while (queue.length > 0) {
        const entry = queue.shift();
        if (!entry) {
            break;
        }
        const { track, children } = parseTrack(entry.node, entry.parentId, index, context);
        flat.push(track);
        for (const child of children) {
            queue.push({ node: child, parentId: track.id });
        }
        index++;
    }
    return flat;
}

export const projectXmlTracks = {
    classifyTrackKind,
    parseChannelInfo,
    parseTrack,
    parseStructure,
};
