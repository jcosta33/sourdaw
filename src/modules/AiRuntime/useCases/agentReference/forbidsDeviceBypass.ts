import { type ProjectContext, type ProjectContextDevice, type ProjectContextTrack } from '../../models/ProjectContext';
import { scanPromptQuotedText } from '../../transformers/promptParser/promptQuotedText';

import { escapeRegExp } from './groundingStrategies/escapeRegExp';
import { getPromptClauses } from './groundingStrategies/getPromptClauses';
import { PROJECT_REFERENCE_MASK_GLYPH } from './groundingStrategies/maskProjectReferences';

type TargetDevice = {
    device: ProjectContextDevice;
    track: ProjectContextTrack;
};

type TextSpan = {
    end: number;
    start: number;
};

type CodePointEntry = {
    rawEnd: number;
    rawStart: number;
    searchEnd: number;
    searchStart: number;
};

type DeviceMatchScope =
    | { kind: 'all'; trackIds: ReadonlySet<string> | null }
    | { kind: 'devices'; deviceIds: ReadonlySet<string> }
    | { kind: 'kind'; kindToken: string; trackIds: ReadonlySet<string> | null };

const ADVERB_MODIFIER_SOURCE = String.raw`(?:ever|even|just|really|actually|accidentally|mistakenly|inadvertently)`;
const OBJECT_MODIFIER_SOURCE = String.raw`(?:any|the|all|our|my|a|an|this|that|device|devices|effect|effects|plugin|plugins|plug-ins?|insert|inserts)`;

const ACTION_NEGATION_SOURCE = String.raw`(?:without|avoid|avoiding|do\s+not|don['’]?t|never)`;
const NO_GERUND_NEGATION_SOURCE = String.raw`(?:with\s+no|no)`;
const TURN_VERB_SOURCE = String.raw`(?:turn|turning|switch|switching|shut|shutting)`;

const NEGATED_BYPASS_ACTION_PATTERN = new RegExp(
    String.raw`(?<![\p{L}\p{N}])${ACTION_NEGATION_SOURCE}(?:\s+(?:${ADVERB_MODIFIER_SOURCE}|${OBJECT_MODIFIER_SOURCE})){0,4}\s+(?:bypass(?:ing)?|disabl(?:e|ing)|deactivat(?:e|ing)|disengag(?:e|ing))(?![\p{L}\p{N}])`,
    'giu'
);

const NEGATED_BYPASS_GERUND_PATTERN = new RegExp(
    String.raw`(?<![\p{L}\p{N}])(?:${NO_GERUND_NEGATION_SOURCE}|not)(?:\s+(?:${ADVERB_MODIFIER_SOURCE}|${OBJECT_MODIFIER_SOURCE})){0,4}\s+(?:bypassing|disabling|deactivating|disengaging)(?![\p{L}\p{N}])`,
    'giu'
);

const NEGATED_TURN_OFF_ADJACENT_PATTERN = new RegExp(
    String.raw`(?<![\p{L}\p{N}])${ACTION_NEGATION_SOURCE}(?:\s+${ADVERB_MODIFIER_SOURCE}){0,3}\s+${TURN_VERB_SOURCE}\s+off(?![\p{L}\p{N}])`,
    'giu'
);

const NEGATED_TURN_OFF_SPLIT_PATTERN = new RegExp(
    String.raw`(?<![\p{L}\p{N}])${ACTION_NEGATION_SOURCE}(?:\s+${ADVERB_MODIFIER_SOURCE}){0,3}\s+${TURN_VERB_SOURCE}\s+([^\s.!?,;]+(?:\s+[^\s.!?,;]+){0,6}?)\s+off(?![\p{L}\p{N}])`,
    'giu'
);

const NEGATED_TURN_VERB_OPEN_PATTERN = new RegExp(
    String.raw`(?<![\p{L}\p{N}])${ACTION_NEGATION_SOURCE}(?:\s+${ADVERB_MODIFIER_SOURCE}){0,3}\s+${TURN_VERB_SOURCE}\b`,
    'iu'
);

const PROHIBITION_CUE_TEST_PATTERNS = [
    NEGATED_BYPASS_ACTION_PATTERN,
    NEGATED_BYPASS_GERUND_PATTERN,
    NEGATED_TURN_OFF_ADJACENT_PATTERN,
    NEGATED_TURN_OFF_SPLIT_PATTERN,
].map((pattern) => new RegExp(pattern.source, pattern.flags.replace('g', '')));

const NON_DEVICE_CONTROL_TERMS = new Set([
    'metronome',
    'click',
    'click track',
    'loop',
    'looping',
    'loop mode',
    'snap',
    'punch',
    'punch in',
    'punch out',
    'monitoring',
    'input monitoring',
    'recording',
    'count in',
    'pre roll',
]);

const SHARED_TEMPORAL_TAIL_SOURCE = String.raw`(?:throughout\b.*|at\s+all\s+times|the\s+whole\s+time|all\s+the\s+time|for\s+(?:now|(?:the\s+)?(?:whole|entire|full|rest\s+of\s+the)\b.*)|during\b.*|while\b.*|when\b.*|please|thanks|thank\s+you|now|too)`;

const LEADING_CONTROL_DETERMINER_PATTERN = /^(?:the|my|our|your|a|an|this|that)\s+/u;
const TRAILING_CONTROL_QUALIFIER_PATTERN = new RegExp(
    String.raw`\s+(?:(?:on|at|in)\s+bar\s+\d+|in\s+the\b.*|${SHARED_TEMPORAL_TAIL_SOURCE})$`,
    'iu'
);

const UNIVERSAL_OBJECT_WORDS = new Set([
    'anything',
    'nothing',
    'everything',
    'it',
    'them',
    'all',
    'any',
    'one',
    'ones',
    'this',
    'that',
    'these',
    'those',
]);

const END_FILLER_WORDS_SOURCE = String.raw`(?:\s+(?:please|thanks|thank\s+you|for\s+now|now|too|throughout|at\s+all\s+times|the\s+whole\s+time|all\s+the\s+time|as\s+is|as\s+it\s+is|as\s+they\s+are))*`;

const END_TAIL_BOUNDARY_SOURCE = String.raw`(?:\s+(?:throughout|while|during|for\s+(?:the\s+)?(?:whole|entire|full|rest\s+of\s+the))\b|\s*\([^)]*\)|\s+[\u2013\u2014-]\s|[.!?]*\s*$)`;

const END_OR_TAIL_SOURCE = String.raw`${END_FILLER_WORDS_SOURCE}(?=${END_TAIL_BOUNDARY_SOURCE})`;

const LEAVE_ALONE_CLOSERS = [
    'as they are',
    'as it is',
    'the same',
    'unchanged',
    'untouched',
    'as is',
    'intact',
    'locked',
    'fixed',
    'alone',
] as const;

const LEAVE_ALONE_CLOSER_SET: ReadonlySet<string> = new Set([...LEAVE_ALONE_CLOSERS, 'be']);

const LEAVE_ALONE_CLOSER_SOURCE = `(?:${LEAVE_ALONE_CLOSERS.map((phrase) => phrase.replaceAll(' ', String.raw`\s+`)).join('|')})`;

const ACTIVE_CLOSER_SOURCE = String.raw`(?:on(?=${END_OR_TAIL_SOURCE})|from\s+(?:being|getting)\s+(?:bypassed|disabled|deactivated|disengaged|turned\s+off|switched\s+off|shut\s+off)|powered\s+on|turned\s+on|switched\s+on|not\s+bypassed|unbypassed|active|enabled|engaged|running)`;

const LEAVE_ONLY_BE_CLOSER_SOURCE = String.raw`be(?=${END_OR_TAIL_SOURCE})`;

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
    /(?<![\p{L}\p{N}])(?:so(?:\s+that)?|while|where|that|making\s+sure|make\s+sure|ensuring|ensure)\s+/giu;

const DIRECT_DEVICE_PROHIBITION_PATTERN = new RegExp(
    String.raw`(?<![\p{L}\p{N}])(?:(?:do\s+not|don['’]?t|never)\s+(?:${ADVERB_MODIFIER_SOURCE}\s+)?(?:touch|change|alter|adjust|modify|edit|affect|mess\s+with)|without\s+(?:${ADVERB_MODIFIER_SOURCE}\s+)?(?:touching|changing|altering|editing))\s+(.+?)(?=\s+(?:for\s+(?:now|(?:the\s+)?(?:whole|entire|full|rest\s+of\s+the))|during|while|when|since|because|until|unless|to)\b|${END_FILLER_WORDS_SOURCE}${END_TAIL_BOUNDARY_SOURCE})`,
    'giu'
);

const PROTECTION_OR_PROHIBITION_OPENER_SOURCE = String.raw`(?:keep|keeping|leave|leaving|preserve|preserving|retain|retaining|with|make\s+sure|ensure|don['’]?t|do\s+not|never|without)`;

const CLAUSE_OPENER_START_PATTERN = new RegExp(
    String.raw`^(?:(?:please|just|always|also|make\s+sure\s+to|ensure\s+to|try\s+to|remember\s+to)\s+)*${PROTECTION_OR_PROHIBITION_OPENER_SOURCE}\b`,
    'iu'
);

const CLAUSE_HAS_CLOSER_PATTERN = new RegExp(
    String.raw`(?<![\p{L}\p{N}])(?:${ACTIVE_CLOSER_SOURCE}|${LEAVE_ALONE_CLOSER_SOURCE}|${LEAVE_ONLY_BE_CLOSER_SOURCE})(?![\p{L}\p{N}])`,
    'iu'
);

const CLAUSE_ACTION_VERB_START_PATTERN =
    /^(?:turn|set|raise|lower|boost|cut|mute|unmute|solo|add|remove|delete|adjust|balance|make|pan|move|copy|rename|freeze|bounce|export)\b/iu;

const OBJECT_TAIL_STOP_PATTERN = new RegExp(
    String.raw`\s+(?:since|because|until|unless|so|to|${SHARED_TEMPORAL_TAIL_SOURCE})(?![\p{L}\p{N}]).*$`,
    'iu'
);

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

function collectQuotedSpans(prompt: string, maskedQuotes: string): TextSpan[] {
    const spans: TextSpan[] = [];
    let start: number | null = null;
    for (let index = 0; index < prompt.length; index += 1) {
        const isMasked = maskedQuotes[index] !== prompt[index];
        if (isMasked && start === null) {
            start = index;
        } else if (!isMasked && start !== null) {
            spans.push({ start, end: index });
            start = null;
        }
    }
    if (start !== null) {
        spans.push({ start, end: prompt.length });
    }
    return spans;
}

function overlapsQuotedSpan(start: number, end: number, quotedSpans: readonly TextSpan[]): boolean {
    return quotedSpans.some((span) => start < span.end && span.start < end);
}

function buildCodePointMap(prompt: string, searchableText: string): CodePointEntry[] | null {
    const entries: CodePointEntry[] = [];
    let rawIndex = 0;
    let searchIndex = 0;
    for (const rawChar of prompt) {
        const rawEnd = rawIndex + rawChar.length;
        const step =
            searchableText[searchIndex] === PROJECT_REFERENCE_MASK_GLYPH
                ? rawChar.length
                : rawChar.toLocaleLowerCase().length;
        const searchEnd = searchIndex + step;
        if (searchEnd > searchableText.length) {
            return null;
        }
        entries.push({ rawStart: rawIndex, rawEnd, searchStart: searchIndex, searchEnd });
        rawIndex = rawEnd;
        searchIndex = searchEnd;
    }
    return searchIndex === searchableText.length ? entries : null;
}

function overlayMaskedQuotes(
    prompt: string,
    maskedQuotes: string,
    searchableText: string
): { map: CodePointEntry[]; text: string } {
    const rawMap = buildCodePointMap(prompt, searchableText);
    if (rawMap === null) {
        const fallbackText = maskedQuotes.toLocaleLowerCase();
        const fallbackMap = buildCodePointMap(maskedQuotes, fallbackText) ?? [];
        return { map: fallbackMap, text: fallbackText };
    }
    let text = '';
    for (const entry of rawMap) {
        const rawSlice = prompt.slice(entry.rawStart, entry.rawEnd);
        const quoteSlice = maskedQuotes.slice(entry.rawStart, entry.rawEnd);
        const searchSlice = searchableText.slice(entry.searchStart, entry.searchEnd);
        text += quoteSlice !== rawSlice ? quoteSlice : searchSlice;
    }
    return { map: rawMap, text };
}

function mapSearchToRaw(
    searchIndex: number,
    map: readonly CodePointEntry[],
    rawLength: number,
    isEnd: boolean
): number {
    for (const entry of map) {
        if (!isEnd && searchIndex < entry.searchEnd) {
            return entry.rawStart;
        }
        if (isEnd && searchIndex <= entry.searchEnd) {
            return entry.rawEnd;
        }
    }
    return rawLength;
}

function nameHasProhibitionCue(name: string): boolean {
    return PROHIBITION_CUE_TEST_PATTERNS.some((pattern) => pattern.test(name));
}

function maskProhibitionCueDeviceNames(text: string, context: ProjectContext): string {
    const names = Array.from(
        new Set(
            context.tracks
                .flatMap((track) => track.devices.flatMap((device) => device.name ?? []))
                .filter((name) => name.length > 0 && nameHasProhibitionCue(name))
        )
    ).toSorted((left, right) => right.length - left.length);

    if (names.length === 0) {
        return text;
    }
    let result = text;
    for (const name of names) {
        const pattern = new RegExp(
            `(?<![\\p{L}\\p{N}])${escapeRegExp(name.toLocaleLowerCase())}(?![\\p{L}\\p{N}])`,
            'giu'
        );
        result = result.replaceAll(pattern, (match) => PROJECT_REFERENCE_MASK_GLYPH.repeat(match.length));
    }
    return result;
}

function normalizeControlPhrase(value: string): string {
    let normalized = value
        .normalize('NFC')
        .toLocaleLowerCase()
        .replaceAll(/[-_]+/gu, ' ')
        .replaceAll(/[^\p{L}\p{N}\s]+/gu, ' ')
        .replaceAll(/\s+/gu, ' ')
        .trim()
        .replace(LEADING_CONTROL_DETERMINER_PATTERN, '');

    let previous = '';
    while (normalized !== previous) {
        previous = normalized;
        normalized = normalized.replace(TRAILING_CONTROL_QUALIFIER_PATTERN, '').trim();
    }
    return normalized;
}

function isNonDeviceControlOnly(objectPhrase: string): boolean {
    const normalized = normalizeControlPhrase(objectPhrase);
    return normalized.length > 0 && NON_DEVICE_CONTROL_TERMS.has(normalized);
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
    return LEAVE_ALONE_CLOSER_SET.has(normalizeSubjectPhrase(closerText));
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

function addEffectKindTokens(aliases: Set<string>, canonicalPhrase: string): void {
    for (const token of canonicalPhrase.split(' ')) {
        if (EFFECT_KIND_NOUNS.has(token)) {
            aliases.add(token);
        }
    }
}

function getDeviceAliases(device: ProjectContextDevice, typeNames: Map<string, string>): Set<string> {
    const aliases = new Set<string>();
    const kindSources = [
        device.type,
        device.type.replace(/^(?:builtin|faust)[-_]/iu, ''),
        ...(device.name ? [device.name] : []),
    ];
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

function splitSubjectItems(rawSubject: string): string[] {
    const items = rawSubject
        .split(COORDINATED_SUBJECT_SEPARATOR_PATTERN)
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
    return items.length > 1 ? items : [rawSubject.trim()];
}

function stripCategory1ObjectTails(text: string): string {
    return text
        .replace(/[.!?]+$/u, '')
        .replace(/\s*\([^)]*\)\s*$/u, '')
        .replace(/\s+[\u2013\u2014-]\s.*$/u, '')
        .replace(OBJECT_TAIL_STOP_PATTERN, '')
        .replace(/\s+(?:as\s+is|as\s+it\s+is|as\s+they\s+are|at\s+all)\s*$/iu, '')
        .replace(/[.!?]+$/u, '')
        .trim();
}

function category1ObjectForbidsTarget(
    rawObject: string,
    target: TargetDevice | null,
    context: ProjectContext
): boolean {
    const trimmed = stripCategory1ObjectTails(rawObject);
    if (trimmed.length === 0) {
        return true;
    }

    const items = splitSubjectItems(trimmed);

    for (const item of items) {
        if (isNonDeviceControlOnly(item)) {
            continue;
        }
        const canonical = stripLeadingQuantifiers(canonicalizePhrase(item));
        if (canonical.length === 0 || UNIVERSAL_OBJECT_WORDS.has(canonical)) {
            return true;
        }
        const scope = resolveDeviceSubject(item, context);
        if (scope === null) {
            return true;
        }
        if (scopeCoversTarget(scope, target, context)) {
            return true;
        }
    }

    return false;
}

function mergeCoordinatedClauses(
    sourceText: string,
    maskedText: string,
    shouldOpenMerge: (clauseText: string) => boolean,
    hasCloser: (clauseText: string) => boolean,
    canMergeNext?: (nextClause: { end: number; masked: string; start: number; text: string }) => boolean
): Array<{ end: number; masked: string; start: number; text: string }> {
    const rawClauses = getPromptClauses(sourceText, maskedText);
    const merged: Array<{ end: number; masked: string; start: number; text: string }> = [];

    for (let index = 0; index < rawClauses.length; index += 1) {
        const current = rawClauses[index]!;
        let text = current.text;
        let masked = current.masked;
        const start = current.start;
        let end = current.end;

        if (shouldOpenMerge(text) && !hasCloser(text)) {
            while (index + 1 < rawClauses.length) {
                const next = rawClauses[index + 1]!;
                const nextTrimmed = next.text.trim();
                const separator = maskedText.slice(end, next.start);
                const isCoordSeparator = /^[\s,]*(?:and\s+)?$/iu.test(separator) && /[,\s]/u.test(separator);
                const nextStartsNewClause =
                    CLAUSE_ACTION_VERB_START_PATTERN.test(nextTrimmed) || CLAUSE_OPENER_START_PATTERN.test(nextTrimmed);
                if (!isCoordSeparator || nextStartsNewClause || (canMergeNext !== undefined && !canMergeNext(next))) {
                    break;
                }
                text = sourceText.slice(start, next.end);
                masked = maskedText.slice(start, next.end);
                end = next.end;
                index += 1;
                if (hasCloser(next.text)) {
                    break;
                }
            }
        }

        merged.push({ end, masked, start, text });
    }

    return merged;
}

function matchesNegatedBypassCategory(input: {
    context: ProjectContext;
    maskedQuotes: string;
    prompt: string;
    searchableText: string;
    target: TargetDevice | null;
}): boolean {
    const overlaid = overlayMaskedQuotes(input.prompt, input.maskedQuotes, input.searchableText);
    const searchText = maskProhibitionCueDeviceNames(overlaid.text, input.context);
    const canMergeNext = (next: { end: number; masked: string; start: number; text: string }): boolean => {
        const rawStart = mapSearchToRaw(next.start, overlaid.map, input.prompt.length, false);
        const rawEnd = mapSearchToRaw(next.end, overlaid.map, input.prompt.length, true);
        const stripped = stripCategory1ObjectTails(input.prompt.slice(rawStart, rawEnd))
            .replace(/\s+off$/iu, '')
            .trim();
        if (stripped.length === 0) {
            return false;
        }
        return splitSubjectItems(stripped).every((item) => {
            const canonical = stripLeadingQuantifiers(canonicalizePhrase(item));
            return (
                isNonDeviceControlOnly(item) ||
                UNIVERSAL_OBJECT_WORDS.has(canonical) ||
                resolveDeviceSubject(item, input.context) !== null
            );
        });
    };
    const clauses = mergeCoordinatedClauses(
        searchText,
        searchText,
        (text) => nameHasProhibitionCue(text) || NEGATED_TURN_VERB_OPEN_PATTERN.test(text),
        () => false,
        canMergeNext
    );

    for (const clause of clauses) {
        for (const pattern of [
            NEGATED_BYPASS_ACTION_PATTERN,
            NEGATED_BYPASS_GERUND_PATTERN,
            NEGATED_TURN_OFF_ADJACENT_PATTERN,
        ]) {
            for (const match of clause.masked.matchAll(pattern)) {
                const afterSearchIndex = clause.start + match.index + match[0].length;
                const clauseRawEnd = mapSearchToRaw(clause.end, overlaid.map, input.prompt.length, true);
                const afterRawIndex = mapSearchToRaw(afterSearchIndex, overlaid.map, input.prompt.length, false);
                const rawObject = input.prompt.slice(afterRawIndex, clauseRawEnd);
                if (category1ObjectForbidsTarget(rawObject, input.target, input.context)) {
                    return true;
                }
            }
        }

        for (const match of clause.masked.matchAll(NEGATED_TURN_OFF_SPLIT_PATTERN)) {
            const matchStart = clause.start + match.index;
            const objectOffset = match[0].indexOf(match[1]!);
            const objectSearchStart = matchStart + objectOffset;
            const objectSearchEnd = objectSearchStart + match[1]!.length;
            const rawStart = mapSearchToRaw(objectSearchStart, overlaid.map, input.prompt.length, false);
            const rawEnd = mapSearchToRaw(objectSearchEnd, overlaid.map, input.prompt.length, true);
            const rawObject = input.prompt.slice(rawStart, rawEnd);
            if (category1ObjectForbidsTarget(rawObject, input.target, input.context)) {
                return true;
            }
        }
    }

    return false;
}

function subjectListForbidsTarget(rawSubject: string, target: TargetDevice | null, context: ProjectContext): boolean {
    const candidates = [rawSubject.trim(), ...splitSubjectItems(rawSubject)];
    return candidates.some((candidate) => {
        const scope = resolveDeviceSubject(candidate, context);
        return scope !== null && scopeCoversTarget(scope, target, context);
    });
}

function preservationMatchForbidsTarget(input: {
    bypasses: boolean;
    clauseStart: number;
    closer: string;
    context: ProjectContext;
    fullMatch: string;
    matchIndex: number;
    quotedSpans: readonly TextSpan[];
    subject: string;
    target: TargetDevice | null;
    verb?: string;
}): boolean {
    const verbEnd = input.matchIndex + (input.verb?.length ?? 4);
    if (overlapsQuotedSpan(input.clauseStart + input.matchIndex, input.clauseStart + verbEnd, input.quotedSpans)) {
        return false;
    }
    const closerStart = input.matchIndex + input.fullMatch.lastIndexOf(input.closer);
    if (
        overlapsQuotedSpan(
            input.clauseStart + closerStart,
            input.clauseStart + closerStart + input.closer.length,
            input.quotedSpans
        )
    ) {
        return false;
    }
    if (normalizeSubjectPhrase(input.closer) === 'be' && input.verb !== 'leave' && input.verb !== 'leaving') {
        return false;
    }
    if (!isLeaveAloneCloser(input.closer) && !input.bypasses) {
        return false;
    }
    return subjectListForbidsTarget(input.subject, input.target, input.context);
}

function buildPreservationClauses(prompt: string, maskedQuotes: string): Array<{ start: number; text: string }> {
    return mergeCoordinatedClauses(
        prompt,
        maskedQuotes,
        (text) => CLAUSE_OPENER_START_PATTERN.test(text.trim()),
        (text) => CLAUSE_HAS_CLOSER_PATTERN.test(text)
    );
}

function clauseForbidsTarget(
    clause: { start: number; text: string },
    quotedSpans: readonly TextSpan[],
    bypasses: boolean,
    target: TargetDevice | null,
    context: ProjectContext
): boolean {
    for (const match of clause.text.matchAll(PROTECTION_VERB_OPEN_PATTERN)) {
        if (
            preservationMatchForbidsTarget({
                bypasses,
                clauseStart: clause.start,
                closer: match[3]!,
                context,
                fullMatch: match[0],
                matchIndex: match.index,
                quotedSpans,
                subject: match[2]!,
                target,
                verb: match[1]!.toLocaleLowerCase(),
            })
        ) {
            return true;
        }
    }

    for (const match of clause.text.matchAll(WITH_PRESERVATION_PATTERN)) {
        if (
            preservationMatchForbidsTarget({
                bypasses,
                clauseStart: clause.start,
                closer: match[2]!,
                context,
                fullMatch: match[0],
                matchIndex: match.index,
                quotedSpans,
                subject: match[1]!,
                target,
            })
        ) {
            return true;
        }
    }

    for (const match of clause.text.matchAll(STAY_VERB_PRESERVATION_PATTERN)) {
        const closer = match[1]!;
        if (overlapsQuotedSpan(clause.start + match.index, clause.start + match.index + match[0].length, quotedSpans)) {
            continue;
        }
        if (!isLeaveAloneCloser(closer) && !bypasses) {
            continue;
        }
        const prefix = clause.text.slice(0, match.index);
        const subjects = [prefix];
        for (const boundary of prefix.matchAll(STAY_SUBJECT_BOUNDARY_PATTERN)) {
            subjects.push(prefix.slice(boundary.index + boundary[0].length));
        }
        if (subjects.some((subject) => subjectListForbidsTarget(subject, target, context))) {
            return true;
        }
    }

    for (const match of clause.text.matchAll(DIRECT_DEVICE_PROHIBITION_PATTERN)) {
        const verbEnd = match.index + match[0].length - match[1]!.length;
        if (overlapsQuotedSpan(clause.start + match.index, clause.start + verbEnd, quotedSpans)) {
            continue;
        }
        if (subjectListForbidsTarget(match[1]!, target, context)) {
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
    const deviceId =
        typeof input.assertedArguments?.deviceId === 'string' ? input.assertedArguments.deviceId : undefined;
    const target = findTargetDevice(input.context, deviceId);

    if (
        bypasses &&
        matchesNegatedBypassCategory({
            context: input.context,
            maskedQuotes,
            prompt: input.prompt,
            searchableText: input.searchableText,
            target,
        })
    ) {
        return true;
    }

    const quotedSpans = collectQuotedSpans(input.prompt, maskedQuotes);
    return buildPreservationClauses(input.prompt, maskedQuotes).some((clause) =>
        clauseForbidsTarget(clause, quotedSpans, bypasses, target, input.context)
    );
}
