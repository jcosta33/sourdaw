import { type ProjectContext, type ProjectContextDevice, type ProjectContextTrack } from '../../models/ProjectContext';
import { scanPromptQuotedText } from '../../transformers/promptParser/promptQuotedText';

import { getPromptClauses } from './groundingStrategies/getPromptClauses';

type TargetDevice = {
    device: ProjectContextDevice;
    track: ProjectContextTrack;
};

type DeviceMatchScope =
    | { kind: 'all'; trackIds: ReadonlySet<string> | null }
    | { kind: 'devices'; deviceIds: ReadonlySet<string> }
    | { kind: 'kind'; kindToken: string; trackIds: ReadonlySet<string> | null };

const NEGATION_SOURCE = String.raw`(?:without|with\s+no|no|avoid|do\s+not|don['’]?t|never|not)`;

const NEGATED_BYPASS_VERB_PATTERN = new RegExp(
    String.raw`(?<![\p{L}\p{N}])${NEGATION_SOURCE}(?:\s+(?:ever|even|just|really|actually|any|the|all|our|my|a|an|this|that|device|devices|effect|effects|plugin|plugins|plug-ins?|insert|inserts)){0,3}\s+(?:bypass(?:ing|ed)?|disabl(?:e|ing|ed)|deactivat(?:e|ing|ed)|disengag(?:e|ing|ed))(?![\p{L}\p{N}])`,
    'iu'
);

const TURN_VERB_SOURCE = String.raw`(?:turn|turning|switch|switching|shut|shutting)`;

const NEGATED_TURN_OFF_ADJACENT_PATTERN = new RegExp(
    String.raw`(?<![\p{L}\p{N}])${NEGATION_SOURCE}(?:\s+(?:ever|even|just|really|actually)){0,2}\s+${TURN_VERB_SOURCE}\s+off(?:\s+([^\s.!?,;]+(?:\s+[^\s.!?,;]+){0,5}))?(?![\p{L}\p{N}])`,
    'giu'
);

const NEGATED_TURN_OFF_SPLIT_PATTERN = new RegExp(
    String.raw`(?<![\p{L}\p{N}])${NEGATION_SOURCE}(?:\s+(?:ever|even|just|really|actually)){0,2}\s+${TURN_VERB_SOURCE}\s+([^\s.!?,;]+(?:\s+[^\s.!?,;]+){0,5})\s+off(?![\p{L}\p{N}])`,
    'giu'
);

const NON_DEVICE_CONTROL_TERMS = new Set([
    'metronome',
    'click',
    'loop',
    'looping',
    'punch',
    'punch in',
    'punch out',
    'monitoring',
    'input monitoring',
    'recording',
    'count in',
    'pre roll',
]);

const LEADING_CONTROL_DETERMINER_PATTERN = /^(?:the|my|our|your|a|an|this|that)\s+/u;

const TRAILING_FILLER_SOURCE = String.raw`(?:\s+(?:please|thanks|thank\s+you|for\s+now|now|too))*[.!?]*\s*$`;

const ACTIVE_CLOSER_SOURCE = String.raw`(?:on(?=${TRAILING_FILLER_SOURCE})|active|enabled|engaged|unbypassed|not\s+bypassed|turned\s+on|switched\s+on|running)`;

const LEAVE_ALONE_CLOSER_SOURCE = String.raw`(?:alone|unchanged|untouched|as\s+it\s+is|as\s+they\s+are|as\s+is|intact|the\s+same|locked|fixed)`;

const LEAVE_ONLY_BE_CLOSER_SOURCE = String.raw`be(?=${TRAILING_FILLER_SOURCE})`;

const PROTECTION_VERB_OPEN_PATTERN = new RegExp(
    String.raw`(?<![\p{L}\p{N}])(keep|keeping|leave|leaving|preserve|preserving|retain|retaining)\s+(.+?)\s+(${ACTIVE_CLOSER_SOURCE}|${LEAVE_ALONE_CLOSER_SOURCE}|${LEAVE_ONLY_BE_CLOSER_SOURCE})(?![\p{L}\p{N}])`,
    'giu'
);

const WITH_PRESERVATION_PATTERN = new RegExp(
    String.raw`(?<![\p{L}\p{N}])with\s+(.+?)\s+(?:(?:left|kept)\s+)?(${ACTIVE_CLOSER_SOURCE}|${LEAVE_ALONE_CLOSER_SOURCE})(?![\p{L}\p{N}])`,
    'giu'
);

const STAY_VERB_PRESERVATION_PATTERN = new RegExp(
    String.raw`\s+(?:stays?|remains?|(?:should|must)\s+(?:stay|remain))\s+(${ACTIVE_CLOSER_SOURCE}|${LEAVE_ALONE_CLOSER_SOURCE})(?![\p{L}\p{N}])`,
    'giu'
);

const STAY_SUBJECT_BOUNDARY_PATTERN =
    /(?<![\p{L}\p{N}])(?:so(?:\s+that)?|while|where|that|making\s+sure|ensuring)\s+/giu;

const DIRECT_DEVICE_PROHIBITION_PATTERN = new RegExp(
    String.raw`(?<![\p{L}\p{N}])(?:(?:do\s+not|don['’]?t|never)\s+(?:touch|change|alter|adjust|modify|edit|affect|mess\s+with)|without\s+(?:touching|changing|altering|editing))\s+(.+?)(?=\s+(?:for|during|while|when|since|because|until|unless)\b|${TRAILING_FILLER_SOURCE})`,
    'giu'
);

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

function overlayMaskedQuotes(prompt: string, maskedQuotes: string, searchableText: string): string {
    if (prompt.length !== maskedQuotes.length || prompt.length !== searchableText.length) {
        return searchableText;
    }
    const chars = searchableText.split('');
    for (let index = 0; index < prompt.length; index += 1) {
        if (maskedQuotes[index] !== prompt[index]) {
            chars[index] = maskedQuotes[index]!;
        }
    }
    return chars.join('');
}

const TRAILING_CONTROL_FILLER_PATTERN = /(?:\s+(?:please|thanks|thank\s+you|for\s+now|now|too))+$/u;

function normalizeControlPhrase(value: string): string {
    return value
        .normalize('NFC')
        .toLocaleLowerCase()
        .replaceAll(/[-_]+/gu, ' ')
        .replaceAll(/[^\p{L}\p{N}\s]+/gu, ' ')
        .replaceAll(/\s+/gu, ' ')
        .trim()
        .replace(LEADING_CONTROL_DETERMINER_PATTERN, '')
        .replace(TRAILING_CONTROL_FILLER_PATTERN, '');
}

function isNonDeviceControlOnly(objectPhrase: string | undefined): boolean {
    if (objectPhrase === undefined) {
        return false;
    }
    const normalized = normalizeControlPhrase(objectPhrase);
    if (normalized.length === 0) {
        return false;
    }
    return NON_DEVICE_CONTROL_TERMS.has(normalized);
}

function hasNegatedTurnOff(clauseText: string): boolean {
    for (const match of clauseText.matchAll(NEGATED_TURN_OFF_ADJACENT_PATTERN)) {
        if (!isNonDeviceControlOnly(match[1])) {
            return true;
        }
    }
    for (const match of clauseText.matchAll(NEGATED_TURN_OFF_SPLIT_PATTERN)) {
        if (!isNonDeviceControlOnly(match[1])) {
            return true;
        }
    }
    return false;
}

function matchesNegatedBypassCategory(prompt: string, maskedQuotes: string, searchableText: string): boolean {
    const unquotedSearchable = overlayMaskedQuotes(prompt, maskedQuotes, searchableText);
    return getPromptClauses(unquotedSearchable, unquotedSearchable).some((clause) => {
        if (NEGATED_BYPASS_VERB_PATTERN.test(clause.masked)) {
            return true;
        }
        return hasNegatedTurnOff(clause.masked);
    });
}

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

function isLeaveAloneCloser(closerText: string): boolean {
    const normalized = normalizeSubjectPhrase(closerText);
    return (
        normalized === 'alone' ||
        normalized === 'unchanged' ||
        normalized === 'untouched' ||
        normalized === 'as is' ||
        normalized === 'as it is' ||
        normalized === 'as they are' ||
        normalized === 'intact' ||
        normalized === 'be' ||
        normalized === 'the same' ||
        normalized === 'locked' ||
        normalized === 'fixed'
    );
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
                const trackIds = new Set<string>();
                for (const other of candidates) {
                    if (other.alias === candidate.alias) {
                        trackIds.add(other.trackId);
                    }
                }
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

function getDeviceAliases(device: ProjectContextDevice, typeNames: Map<string, string>): Set<string> {
    const aliases = new Set<string>();
    const rawValues = [
        device.id,
        device.type,
        device.type.replace(/^builtin[-_]/iu, ''),
        ...(device.name ? [device.name] : []),
    ];
    const typeDisplayName = typeNames.get(device.type.toLocaleLowerCase());
    if (typeDisplayName) {
        rawValues.push(typeDisplayName);
    }
    for (const raw of rawValues) {
        const canonical = canonicalizePhrase(raw);
        if (canonical.length > 0) {
            aliases.add(canonical);
        }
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
        const trackIds = resolveTrackIds(suffixMatch[2]!, context);
        if (trackIds !== null) {
            const qualifiedScope = resolveDeviceHead(suffixMatch[1]!, trackIds, context, typeNames);
            if (qualifiedScope !== null) {
                return qualifiedScope;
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

function clauseForbidsTarget(
    clauseText: string,
    bypasses: boolean,
    target: TargetDevice | null,
    context: ProjectContext
): boolean {
    for (const match of clauseText.matchAll(PROTECTION_VERB_OPEN_PATTERN)) {
        const verb = match[1]!.toLocaleLowerCase();
        const subject = match[2]!;
        const closer = match[3]!;
        if (normalizeSubjectPhrase(closer) === 'be' && verb !== 'leave' && verb !== 'leaving') {
            continue;
        }
        const appliesToPolarity = isLeaveAloneCloser(closer) || bypasses;
        if (!appliesToPolarity) {
            continue;
        }
        const scope = resolveDeviceSubject(subject, context);
        if (scope !== null && scopeCoversTarget(scope, target, context)) {
            return true;
        }
    }

    for (const match of clauseText.matchAll(WITH_PRESERVATION_PATTERN)) {
        const subject = match[1]!;
        const closer = match[2]!;
        const appliesToPolarity = isLeaveAloneCloser(closer) || bypasses;
        if (!appliesToPolarity) {
            continue;
        }
        const scope = resolveDeviceSubject(subject, context);
        if (scope !== null && scopeCoversTarget(scope, target, context)) {
            return true;
        }
    }

    for (const match of clauseText.matchAll(STAY_VERB_PRESERVATION_PATTERN)) {
        const closer = match[1]!;
        const appliesToPolarity = isLeaveAloneCloser(closer) || bypasses;
        if (!appliesToPolarity) {
            continue;
        }
        const prefix = clauseText.slice(0, match.index);
        const candidates = [prefix];
        for (const boundary of prefix.matchAll(STAY_SUBJECT_BOUNDARY_PATTERN)) {
            candidates.push(prefix.slice(boundary.index + boundary[0].length));
        }
        for (const subject of candidates) {
            const scope = resolveDeviceSubject(subject, context);
            if (scope !== null && scopeCoversTarget(scope, target, context)) {
                return true;
            }
        }
    }

    for (const match of clauseText.matchAll(DIRECT_DEVICE_PROHIBITION_PATTERN)) {
        const subject = match[1]!;
        const scope = resolveDeviceSubject(subject, context);
        if (scope !== null && scopeCoversTarget(scope, target, context)) {
            return true;
        }
    }

    return false;
}

/**
 * Whether the request forbids bypassing (or, for leave-alone phrasing, toggling) the target device.
 *
 * Complements `isNegatedIntent` for open-ended requests where `bypassDevice` is otherwise admitted
 * through the creative whole-prompt route.
 */
export function forbidsDeviceBypass(input: {
    assertedArguments?: Record<string, unknown>;
    context: ProjectContext;
    prompt: string;
    searchableText: string;
}): boolean {
    const bypasses = input.assertedArguments?.bypassed !== false;
    const maskedQuotes = scanPromptQuotedText(input.prompt).maskedText;

    if (bypasses && matchesNegatedBypassCategory(input.prompt, maskedQuotes, input.searchableText)) {
        return true;
    }

    const deviceId =
        typeof input.assertedArguments?.deviceId === 'string' ? input.assertedArguments.deviceId : undefined;
    const target = findTargetDevice(input.context, deviceId);

    return getPromptClauses(maskedQuotes, maskedQuotes).some((clause) =>
        clauseForbidsTarget(clause.masked, bypasses, target, input.context)
    );
}
