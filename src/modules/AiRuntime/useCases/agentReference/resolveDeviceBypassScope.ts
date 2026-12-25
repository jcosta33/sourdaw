import { type ProjectContext, type ProjectContextDevice, type ProjectContextTrack } from '../../models/ProjectContext';

export type TargetDevice = {
    device: ProjectContextDevice;
    track: ProjectContextTrack;
};

export type DeviceMatchScope =
    | { kind: 'all'; trackIds: ReadonlySet<string> | null }
    | { kind: 'devices'; deviceIds: ReadonlySet<string> }
    | { kind: 'kind'; kindToken: string; trackIds: ReadonlySet<string> | null };

const COORDINATED_SUBJECT_SEPARATOR_PATTERN = /\s*,\s*(?:and|or)?\s*|\s+(?:and|or)\s+/iu;

const LEADING_QUANTIFIER_PATTERN =
    /^(?:(?:all\s+of\s+the|all\s+the|all|every|any\s+of\s+the|any|each|both|the|my|our|your|this|that|these|those|existing|current|other|remaining|rest\s+of\s+the)\s+)+/u;

const TRACK_SUFFIX_PATTERN = /\s+(?:track|bus|channel)$/u;
const TRACK_QUALIFIER_SUFFIX_PATTERN = /^(.+?)\s+(?:on|for|in)\s+(.+)$/u;

const GENERIC_DEVICE_NOUNS = new Set([
    'device',
    'effect',
    'plugin',
    'insert',
    'processor',
    'fx',
    'chain',
    'effect chain',
    'plugin chain',
    'fx chain',
    'insert chain',
    'signal chain',
]);

const EFFECT_KIND_NOUNS = new Set([
    'eq',
    'compressor',
    'reverb',
    'delay',
    'filter',
    'limiter',
    'gate',
    'chorus',
    'flanger',
    'phaser',
    'saturator',
    'distortion',
]);

const TOKEN_CANONICAL_FORMS: Readonly<Record<string, string>> = {
    eqs: 'eq',
    equalizer: 'eq',
    equalizers: 'eq',
    compressors: 'compressor',
    reverbs: 'reverb',
    delays: 'delay',
    filters: 'filter',
    limiters: 'limiter',
    gates: 'gate',
    choruses: 'chorus',
    flangers: 'flanger',
    phasers: 'phaser',
    saturators: 'saturator',
    distortions: 'distortion',
    devices: 'device',
    effects: 'effect',
    plugins: 'plugin',
    'plug-in': 'plugin',
    'plug-ins': 'plugin',
    inserts: 'insert',
    processors: 'processor',
    chains: 'chain',
};

function normalizeSubjectPhrase(value: string): string {
    return value
        .normalize('NFC')
        .toLocaleLowerCase()
        .replaceAll(/['’]s\b/gu, '')
        .replaceAll(/s['’](?=\s|$)/gu, 's')
        .replaceAll(/plug[\p{Pd}\s]+ins?\b/gu, 'plugin')
        .replaceAll(/[^\p{L}\p{N}\s]+/gu, ' ')
        .replaceAll(/\s+/gu, ' ')
        .trim();
}

function canonicalizePhrase(value: string): string {
    const normalized = normalizeSubjectPhrase(value);
    if (normalized.length === 0) {
        return '';
    }
    return normalized
        .split(' ')
        .map((token) => TOKEN_CANONICAL_FORMS[token] ?? token)
        .join(' ');
}

function stripLeadingQuantifiers(phrase: string): string {
    return phrase.replace(LEADING_QUANTIFIER_PATTERN, '').trim();
}

function getTrackAliases(track: ProjectContextTrack): string[] {
    const aliases = new Set<string>();
    for (const raw of [track.id, track.name]) {
        const normalized = canonicalizePhrase(raw);
        if (normalized.length > 0) {
            aliases.add(normalized);
        }
    }
    return [...aliases];
}

function resolveTrackIds(phrase: string, context: ProjectContext): ReadonlySet<string> | null {
    const cleaned = stripLeadingQuantifiers(canonicalizePhrase(phrase)).replace(TRACK_SUFFIX_PATTERN, '').trim();
    if (cleaned.length === 0) {
        return null;
    }
    const matching = new Set<string>();
    for (const track of context.tracks) {
        if (getTrackAliases(track).includes(cleaned)) {
            matching.add(track.id);
        }
    }
    return matching.size > 0 ? matching : null;
}

function splitTrackPrefix(
    phrase: string,
    context: ProjectContext
): { head: string; trackIds: ReadonlySet<string> } | null {
    const candidates: Array<{ alias: string; trackId: string }> = [];
    for (const track of context.tracks) {
        for (const alias of getTrackAliases(track)) {
            candidates.push({ alias, trackId: track.id });
        }
    }
    candidates.sort((left, right) => right.alias.length - left.alias.length);

    for (const candidate of candidates) {
        for (const suffix of [' track ', ' bus ', ' channel ', ' ']) {
            const prefix = `${candidate.alias}${suffix}`;
            if (phrase.startsWith(prefix)) {
                const head = stripLeadingQuantifiers(phrase.slice(prefix.length));
                if (head.length === 0) {
                    continue;
                }
                const trackIds = new Set(
                    candidates.filter((other) => other.alias === candidate.alias).map((other) => other.trackId)
                );
                return { head, trackIds };
            }
        }
    }
    return null;
}

function getDeviceTypeNameMap(context: ProjectContext): Map<string, string> {
    const typeNames = new Map<string, string>();
    for (const entry of context.availableDeviceTypes ?? []) {
        typeNames.set(entry.id.toLocaleLowerCase(), entry.name);
    }
    return typeNames;
}

function addEffectKindTokens(aliases: Set<string>, canonicalPhrase: string): void {
    for (const token of canonicalPhrase.split(' ')) {
        if (EFFECT_KIND_NOUNS.has(token)) {
            aliases.add(token);
        }
    }
}

function getDeviceAliases(device: ProjectContextDevice, typeNames: Map<string, string>): Set<string> {
    const aliases = new Set<string>();
    const kindSources = [device.type, device.type.replace(/^(?:builtin|faust)[-_]/iu, '')];
    if (device.name) {
        kindSources.push(device.name);
    }
    const typeDisplayName = typeNames.get(device.type.toLocaleLowerCase());
    if (typeDisplayName) {
        kindSources.push(typeDisplayName);
    }

    const idCanonical = canonicalizePhrase(device.id);
    if (idCanonical.length > 0) {
        aliases.add(idCanonical);
    }

    for (const raw of kindSources) {
        const canonical = canonicalizePhrase(raw);
        if (canonical.length === 0) {
            continue;
        }
        aliases.add(canonical);
        addEffectKindTokens(aliases, canonical);
    }
    return aliases;
}

function findMatchingDevices(
    head: string,
    trackIds: ReadonlySet<string> | null,
    context: ProjectContext,
    typeNames: Map<string, string>
): ReadonlySet<string> {
    const matched = new Set<string>();
    for (const track of context.tracks) {
        if (trackIds !== null && !trackIds.has(track.id)) {
            continue;
        }
        for (const device of track.devices) {
            if (getDeviceAliases(device, typeNames).has(head)) {
                matched.add(device.id);
            }
        }
    }
    return matched;
}

function resolveDeviceHead(
    head: string,
    trackIds: ReadonlySet<string> | null,
    context: ProjectContext,
    typeNames: Map<string, string>
): DeviceMatchScope | null {
    const cleanedHead = stripLeadingQuantifiers(head);
    if (cleanedHead.length === 0) {
        return null;
    }
    if (GENERIC_DEVICE_NOUNS.has(cleanedHead)) {
        return { kind: 'all', trackIds };
    }
    const matchingDevices = findMatchingDevices(cleanedHead, trackIds, context, typeNames);
    if (matchingDevices.size > 0) {
        return { kind: 'devices', deviceIds: matchingDevices };
    }
    if (EFFECT_KIND_NOUNS.has(cleanedHead)) {
        return { kind: 'kind', kindToken: cleanedHead, trackIds };
    }
    return null;
}

function resolveDeviceSubject(rawSubject: string, context: ProjectContext): DeviceMatchScope | null {
    const normalized = stripLeadingQuantifiers(canonicalizePhrase(rawSubject));
    if (normalized.length === 0) {
        return null;
    }
    const typeNames = getDeviceTypeNameMap(context);

    const directScope = resolveDeviceHead(normalized, null, context, typeNames);
    if (directScope !== null) {
        return directScope;
    }

    const suffixMatch = TRACK_QUALIFIER_SUFFIX_PATTERN.exec(normalized);
    if (suffixMatch) {
        const [, headPart, trackPart] = suffixMatch;
        if (headPart !== undefined && trackPart !== undefined) {
            const trackIds = resolveTrackIds(trackPart, context);
            if (trackIds !== null) {
                const qualifiedScope = resolveDeviceHead(headPart, trackIds, context, typeNames);
                if (qualifiedScope !== null) {
                    return qualifiedScope;
                }
            }
        }
    }

    const prefixSplit = splitTrackPrefix(normalized, context);
    if (prefixSplit !== null) {
        return resolveDeviceHead(prefixSplit.head, prefixSplit.trackIds, context, typeNames);
    }

    return null;
}

function scopeCoversTarget(scope: DeviceMatchScope, target: TargetDevice | null, context: ProjectContext): boolean {
    if (target === null) {
        return true;
    }
    if (scope.kind === 'all') {
        return scope.trackIds === null || scope.trackIds.has(target.track.id);
    }
    if (scope.kind === 'devices') {
        return scope.deviceIds.has(target.device.id);
    }
    if (scope.trackIds !== null && !scope.trackIds.has(target.track.id)) {
        return false;
    }
    const typeNames = getDeviceTypeNameMap(context);
    return getDeviceAliases(target.device, typeNames).has(scope.kindToken);
}

function findTargetDevice(context: ProjectContext, deviceId: string | undefined): TargetDevice | null {
    if (deviceId === undefined) {
        return null;
    }
    for (const track of context.tracks) {
        for (const device of track.devices) {
            if (device.id === deviceId) {
                return { device, track };
            }
        }
    }
    return null;
}

function splitSubjectItems(rawSubject: string): string[] {
    const items = rawSubject
        .split(COORDINATED_SUBJECT_SEPARATOR_PATTERN)
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
    return items.length > 1 ? items : [rawSubject.trim()];
}

export const deviceBypassScope = {
    canonicalizePhrase,
    findTargetDevice,
    normalizeSubjectPhrase,
    resolveDeviceSubject,
    scopeCoversTarget,
    splitSubjectItems,
    stripLeadingQuantifiers,
};
