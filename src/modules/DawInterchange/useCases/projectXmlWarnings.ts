import { clampFaderGain, dbToGain } from '#/utils/audioLevelLaw';

import { DAW_PROJECT_XML_TAGS } from './dawProjectXmlTagNames';

import type { DawProjectImportWarning, DawProjectParsedTrack } from './dawProjectTypes';
import type { XmlQuery } from './xmlHelpers';

const { AUDIO, CLIP, DEVICES, MARKER, NOTES, PAN, POINTS, VOLUME } = DAW_PROJECT_XML_TAGS;

export type ParseContext = {
    /** Map from track XML id to our own stable id. */
    trackIdMap: Map<string, string>;
    /** Map from channel XML id (used in mixer / track `destination`) to track id. */
    channelToTrackId: Map<string, string>;
    /** Default time unit for nested timelines where the attribute is absent. */
    defaultTimeUnit: 'beats' | 'seconds';
    /** Initial tempo in bpm — used to convert seconds to beats when needed. */
    tempo: number;
    trackNames: Map<string, string>;
    elementOrder: Map<Element, number>;
    warnings: DawProjectImportWarning[];
    channels: { node: XmlQuery; owner: string; kind: DawProjectParsedTrack['kind'] }[];
    rejectedContents: { node: XmlQuery; owner: string }[];
    secondsPositions: { node: XmlQuery; name: string; owner: string; seconds: number; beat: number; detail: string }[];
};

export type WarnRequest = {
    kind: DawProjectImportWarning['kind'];
    name: string;
    owner: string;
    handling?: DawProjectImportWarning['handling'];
    details?: string[];
};

export type WarnNamedDescendantsOptions = {
    retainedClips?: Set<number>;
    contentCovered?: boolean;
};

function warn(context: ParseContext, node: XmlQuery, request: WarnRequest): void {
    const { kind, name, owner } = request;
    const handling = request.handling ?? 'dropped';
    const details = request.details;
    const sourceOrder = context.elementOrder.get(node.element) ?? -1;
    const existing = context.warnings.find((warning) => warning.sourceOrder === sourceOrder);
    if (existing) {
        if (handling === 'dropped' && existing.handling !== 'dropped') {
            existing.kind = kind;
            existing.handling = 'dropped';
            delete existing.details;
        }
        if (handling === 'partial' && existing.handling !== 'dropped') {
            const existingDetails = existing.details ?? [];
            const newDetails = details ?? [];
            existing.details = [...new Set([...existingDetails, ...newDetails])];
        }
        return;
    }
    const warning: DawProjectImportWarning = {
        kind,
        name,
        sourceType: node.element.tagName,
        sourceId: node.attr('id') ?? undefined,
        context: owner,
        handling,
        sourceOrder,
    };
    if (details) {
        warning.details = details;
    }
    context.warnings.push(warning);
}

function childDisplayName(child: XmlQuery): string | null {
    const rawName = child.attr('name') ?? child.attr('deviceName');
    return rawName?.trim() ? rawName : null;
}

function isIndependentChild(child: XmlQuery, node: XmlQuery): boolean {
    const tag = child.element.tagName;
    return (
        tag === CLIP ||
        node.element.tagName === DEVICES ||
        tag === 'Send' ||
        (tag === 'ClipSlot' &&
            ((child.attrBool('hasStop', false) && child.child(CLIP) === null) ||
                Boolean(child.attr('color')) ||
                Boolean(child.attr('comment'))))
    );
}

function isSemanticContentTag(tag: string): boolean {
    return [NOTES, AUDIO, 'Video', POINTS, 'Warps', MARKER].includes(tag);
}

function defaultContentCovered(node: XmlQuery): boolean {
    return [CLIP, NOTES, POINTS, 'TempoAutomation', 'TimeSignatureAutomation', 'Warps'].includes(node.element.tagName);
}

function reportsUnsupportedChild(child: XmlQuery, node: XmlQuery, contentCovered: boolean): boolean {
    const tag = child.element.tagName;
    return (
        childDisplayName(child) !== null ||
        isIndependentChild(child, node) ||
        (isSemanticContentTag(tag) && !contentCovered)
    );
}

function warnUnreportedChild(context: ParseContext, child: XmlQuery, owner: string, order: number): void {
    if (context.warnings.some((warning) => warning.sourceOrder === order)) {
        return;
    }
    const label = childDisplayName(child) ?? child.element.tagName;
    warn(context, child, { kind: 'unsupported-element', name: label, owner });
}

function warnNamedDescendants(
    context: ParseContext,
    node: XmlQuery,
    owner: string,
    options: WarnNamedDescendantsOptions = {}
): void {
    const retainedClips = options.retainedClips ?? new Set<number>();
    const contentCovered = options.contentCovered ?? defaultContentCovered(node);
    for (const child of node.children()) {
        const order = context.elementOrder.get(child.element) ?? -1;
        const tag = child.element.tagName;
        if (tag === CLIP && retainedClips.has(order)) {
            continue;
        }
        let childOwner = owner;
        if (reportsUnsupportedChild(child, node, contentCovered)) {
            warnUnreportedChild(context, child, owner, order);
            childOwner = childDisplayName(child) ?? tag;
        }
        warnNamedDescendants(context, child, childOwner, {
            retainedClips,
            contentCovered: contentCovered || tag === CLIP || isSemanticContentTag(tag),
        });
    }
}

function warnTimelineMetadata(context: ParseContext, node: XmlQuery, owner: string, defaultName?: string): void {
    const details: string[] = [];
    const name = node.attr('name');
    if (name?.trim() && name !== node.element.tagName && name !== owner && name !== defaultName) {
        details.push('timeline name');
    }
    if (node.attr('color')) {
        details.push('timeline color');
    }
    if (node.attr('comment')) {
        details.push('timeline comment');
    }
    if (details.length > 0) {
        warn(context, node, {
            kind: 'unsupported-element',
            name: name ?? node.element.tagName,
            owner,
            handling: 'partial',
            details,
        });
    }
}

function hasMixerBounds(node: XmlQuery): boolean {
    const tag = node.element.tagName;
    if (tag !== VOLUME && tag !== PAN) {
        return false;
    }
    const unit = node.attr('unit');
    const normalizedPan = tag === PAN && (unit === null || unit === 'linear' || unit === 'normalized');
    return ['min', 'max'].some((name) => {
        const raw = node.attr(name);
        if (raw === null) {
            return false;
        }
        const defaultBound = name === 'min' ? 0 : 1;
        return !normalizedPan || raw.trim() === '' || Number(raw) !== defaultBound;
    });
}

function isDecibelInfinity(rawValue: string): boolean {
    const trimmed = rawValue.trim().toLowerCase();
    return trimmed === '-inf' || trimmed === '-infinity';
}

function isInvalidParameterValue(node: XmlQuery): boolean {
    const tag = node.element.tagName;
    if (tag !== VOLUME && tag !== PAN) {
        return false;
    }
    const rawValue = node.attr('value');
    if (rawValue === null) {
        return false;
    }
    if (tag === VOLUME && node.attr('unit') === 'decibel' && isDecibelInfinity(rawValue)) {
        return false;
    }
    return rawValue.trim() === '' || !Number.isFinite(node.attrNumber('value', Number.NaN));
}

function volumeValueDetail(node: XmlQuery): string | null {
    if (node.attr('unit') === 'decibel') {
        const rawValue = node.attr('value');
        if (rawValue !== null && isDecibelInfinity(rawValue)) {
            return null;
        }
        const linear = dbToGain(node.attrNumber('value', 0));
        return clampFaderGain(linear) !== linear ? 'volume range' : null;
    }
    const value = node.attrNumber('value', 0);
    return clampFaderGain(value) !== value ? 'volume range' : null;
}

function parameterValueDetail(node: XmlQuery): string | null {
    if (isInvalidParameterValue(node)) {
        return 'invalid parameter value';
    }
    if (node.element.tagName === VOLUME) {
        return volumeValueDetail(node);
    }
    const value = node.attrNumber('value', 0);
    if (node.element.tagName === PAN && (value < 0 || value > 1)) {
        return 'pan range';
    }
    return null;
}

function parameterMetadataDetails(node: XmlQuery, units: string[]): string[] {
    const details: string[] = [];
    const name = node.attr('name');
    if (name && name !== node.element.tagName) {
        details.push('parameter name');
    }
    if (node.attr('color')) {
        details.push('parameter color');
    }
    if (node.attr('comment')) {
        details.push('parameter comment');
    }
    const unit = node.attr('unit');
    if (unit && !units.includes(unit)) {
        details.push('parameter unit');
    }
    if (hasMixerBounds(node)) {
        details.push('parameter bounds');
    }
    const valueDetail = parameterValueDetail(node);
    if (valueDetail) {
        details.push(valueDetail);
    }
    return details;
}

function warnParameterMetadata(context: ParseContext, node: XmlQuery | null, owner: string, units: string[]): void {
    if (!node) {
        return;
    }
    const details = parameterMetadataDetails(node, units);
    if (details.length > 0) {
        warn(context, node, {
            kind: 'unsupported-element',
            name: node.attr('name') ?? node.element.tagName,
            owner,
            handling: 'partial',
            details,
        });
    }
}

export const projectXmlWarnings = {
    warn,
    warnNamedDescendants,
    warnTimelineMetadata,
    hasMixerBounds,
    warnParameterMetadata,
};
