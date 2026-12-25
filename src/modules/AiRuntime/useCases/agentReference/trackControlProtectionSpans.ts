import { CLOSED_EXTENDED_CLAUSE_CLOSER } from './closedProtectionClosers';
import { getReferenceRanges, type ReferenceRange } from './groundingStrategies/getReferenceRanges';
import { normalizePromptText } from './groundingStrategies/normalizePromptText';
import {
    ALL_PROTECTION_VERB,
    CLOSED_EXTENDED_PROTECTION_VERB,
    EXTENDED_PROTECTION_VERB,
    FINITE_PROTECTION_VERB,
    GERUND_PROTECTION_VERB,
    PROTECTION_CLAUSE_OPENING,
} from './protectionVerbs';
import { vcaTargetPromptScope } from './vcaTargetPromptScope';

const { collectNamedProjectTracks } = vcaTargetPromptScope;

const TRACK_CONTROL_PROTECTION_VERB_START = new RegExp(String.raw`^${ALL_PROTECTION_VERB}\b`, 'u');
const CLOSED_EXTENDED_VERB_START = new RegExp(String.raw`^${CLOSED_EXTENDED_PROTECTION_VERB}\b`, 'u');
const CLOSED_EXTENDED_VERB_ONLY = new RegExp(String.raw`^${CLOSED_EXTENDED_PROTECTION_VERB}$`, 'iu');
const EXTENDED_VERB_ONLY = new RegExp(String.raw`^${EXTENDED_PROTECTION_VERB}$`, 'iu');
const CLAUSE_OPENING_AT_END = new RegExp(String.raw`${PROTECTION_CLAUSE_OPENING}$`, 'iu');
const ALL_PROTECTION_VERB_GLOBAL = new RegExp(String.raw`\b${ALL_PROTECTION_VERB}\b`, 'giu');
const FINITE_PROTECTION_VERB_GLOBAL = new RegExp(String.raw`\b${FINITE_PROTECTION_VERB}\b`, 'giu');
const GERUND_PROTECTION_VERB_GLOBAL = new RegExp(String.raw`\b${GERUND_PROTECTION_VERB}\b`, 'giu');
const CLOSED_EXTENDED_CLAUSE_GLOBAL = new RegExp(CLOSED_EXTENDED_CLAUSE_CLOSER.source, 'giu');
const STAY_OR_UNCHANGED_PATTERN = /\b(?:stays|remains|unchanged)\b/iu;

type TrackRef = { id: string; name: string };
type GuardedVerbMatch = { match: RegExpExecArray; closedEnd?: number };

function matchClosedExtendedEnd(text: string, verbIndex: number): number | undefined {
    const matcher = new RegExp(CLOSED_EXTENDED_CLAUSE_GLOBAL.source, 'giu');
    matcher.lastIndex = verbIndex;
    const closed = matcher.exec(text);
    if (closed === null || closed.index !== verbIndex) {
        return undefined;
    }
    return closed.index + closed[0].length;
}

function isGuardedExtendedVerb(verb: string, prefix: string): boolean {
    return !EXTENDED_VERB_ONLY.test(verb) || CLAUSE_OPENING_AT_END.test(prefix);
}

function findGuardedVerbMatch(text: string, pattern: RegExp): GuardedVerbMatch | null {
    for (const match of text.matchAll(pattern)) {
        if (!isGuardedExtendedVerb(match[0], text.slice(0, match.index))) {
            continue;
        }
        if (CLOSED_EXTENDED_VERB_ONLY.test(match[0])) {
            const closedEnd = matchClosedExtendedEnd(text, match.index);
            if (closedEnd === undefined) {
                continue;
            }
            return { match, closedEnd };
        }
        return { match };
    }
    return null;
}

function findFollowingProtectionMatch(clauseText: string): RegExpExecArray | null {
    const lowered = clauseText.toLowerCase();
    const candidates: RegExpExecArray[] = [];
    for (const match of lowered.matchAll(ALL_PROTECTION_VERB_GLOBAL)) {
        if (!isGuardedExtendedVerb(match[0], lowered.slice(0, match.index))) {
            continue;
        }
        if (CLOSED_EXTENDED_VERB_ONLY.test(match[0]) && matchClosedExtendedEnd(lowered, match.index) === undefined) {
            continue;
        }
        candidates.push(match);
    }
    const stateMatch = STAY_OR_UNCHANGED_PATTERN.exec(lowered);
    if (stateMatch !== null) {
        candidates.push(stateMatch);
    }
    candidates.sort((left, right) => left.index - right.index);
    return candidates[0] ?? null;
}

function isTrackControlProtectionVerb(normalized: string): boolean {
    return TRACK_CONTROL_PROTECTION_VERB_START.test(normalized);
}

function clauseNamesProjectTrack(clauseText: string, tracks: readonly TrackRef[]): boolean {
    const normalized = normalizePromptText(clauseText);
    return tracks.some((track) => {
        const references = [normalizePromptText(track.id), normalizePromptText(track.name)].filter(
            (reference) => reference.length > 0
        );
        return references.some((reference) => normalized.includes(reference));
    });
}

function followingClauseStillNamesTrackControlTarget(clauseText: string, tracks: readonly TrackRef[]): boolean {
    const protection = findFollowingProtectionMatch(clauseText);
    if (protection?.index === undefined) {
        return false;
    }
    const lowered = clauseText.toLowerCase();
    if (protection.index > 0) {
        const prefixTrackIds = collectNamedProjectTracks(
            normalizePromptText(lowered.slice(0, protection.index)),
            tracks
        );
        const spanTrackIds = new Set(
            collectNamedProjectTracks(normalizePromptText(lowered.slice(protection.index)), tracks)
        );
        if (prefixTrackIds.some((trackId) => !spanTrackIds.has(trackId))) {
            return true;
        }
    }
    const afterVerb = normalizePromptText(lowered.slice(protection.index + protection[0].length));
    const unchanged = /\bunchanged\b/iu.exec(afterVerb);
    let remainder: string;
    if (unchanged === null) {
        remainder = afterVerb.slice(endIndexAfterLeaveObject(afterVerb, tracks) ?? afterVerb.length);
    } else {
        remainder = afterVerb.slice(unchanged.index + unchanged[0].length);
    }
    return collectNamedProjectTracks(remainder, tracks).length > 0;
}

function isTrackControlProtectionQualifier(clauseText: string, tracks: readonly TrackRef[]): boolean {
    if (followingClauseStillNamesTrackControlTarget(clauseText, tracks)) {
        return false;
    }
    const normalized = normalizePromptText(clauseText);
    if (/\b(?:stays|remains)\b/u.test(normalized) || /\bunchanged\b/u.test(normalized)) {
        return true;
    }
    if (!isTrackControlProtectionVerb(normalized) || !clauseNamesProjectTrack(clauseText, tracks)) {
        return false;
    }
    if (CLOSED_EXTENDED_VERB_START.test(normalized)) {
        return CLOSED_EXTENDED_CLAUSE_CLOSER.test(clauseText.toLowerCase());
    }
    return true;
}

function sliceThroughLaterTrackControlIntent(input: {
    text: string;
    startIndex: number;
    searchFrom: number;
    laterTrackControlIntent: RegExp;
    keepRemainderWhenNoLaterIntent?: boolean;
}): string {
    const { text, startIndex, searchFrom, laterTrackControlIntent, keepRemainderWhenNoLaterIntent = false } = input;
    const laterIntent = laterTrackControlIntent.exec(text.slice(searchFrom));
    let end = text.length;
    if (laterIntent?.index !== undefined) {
        end = searchFrom + laterIntent.index;
    } else if (keepRemainderWhenNoLaterIntent) {
        end = searchFrom;
    }
    return `${text.slice(0, startIndex)}${text.slice(end)}`.trim();
}

function leftmostNamedTrackRange(text: string, tracks: readonly TrackRef[]): ReferenceRange | undefined {
    const namedIds = new Set(collectNamedProjectTracks(text, tracks));
    let leftmost: ReferenceRange | undefined;
    for (const track of tracks) {
        if (!namedIds.has(track.id)) {
            continue;
        }
        const references = [track.id, track.name].filter((reference) => reference.length > 0);
        for (const reference of references) {
            for (const range of getReferenceRanges(text, reference)) {
                if (
                    leftmost === undefined ||
                    range.start < leftmost.start ||
                    (range.start === leftmost.start && range.end > leftmost.end)
                ) {
                    leftmost = range;
                }
            }
        }
    }
    return leftmost;
}

function endIndexAfterStandalonePronoun(text: string, named: ReferenceRange | undefined): number | undefined {
    const pronoun = /\b(?:it|that|this)\b/iu.exec(text);
    if (pronoun === null) {
        return undefined;
    }
    const pronounEnd = pronoun.index + pronoun[0].length;
    if (named !== undefined && named.start < pronoun.index) {
        return undefined;
    }
    const introducesNamedTrack = named !== undefined && /^\s*$/u.test(text.slice(pronounEnd, named.start));
    if (introducesNamedTrack && !/^it$/iu.test(pronoun[0])) {
        return undefined;
    }
    return pronounEnd;
}

function endIndexAfterLeaveObject(text: string, tracks: readonly TrackRef[]): number | undefined {
    const named = leftmostNamedTrackRange(text, tracks);
    return endIndexAfterStandalonePronoun(text, named) ?? named?.end;
}

function stripLeadingProtectionSpan(input: {
    text: string;
    match: RegExpExecArray;
    tracks: readonly TrackRef[];
    laterTrackControlIntent: RegExp;
    mutedComplement: RegExp;
}): string {
    const { text, match, tracks, laterTrackControlIntent, mutedComplement } = input;
    const afterStart = match.index + match[0].length;
    const after = text.slice(afterStart);
    if (mutedComplement.test(after)) {
        return text;
    }
    const leaveObjectEnd = endIndexAfterLeaveObject(after, tracks);
    if (leaveObjectEnd === undefined) {
        return sliceThroughLaterTrackControlIntent({
            text,
            startIndex: match.index,
            searchFrom: afterStart,
            laterTrackControlIntent,
        });
    }
    return sliceThroughLaterTrackControlIntent({
        text,
        startIndex: match.index,
        searchFrom: afterStart + leaveObjectEnd,
        laterTrackControlIntent,
        keepRemainderWhenNoLaterIntent: true,
    });
}

function stripGerundProtectionSpan(input: {
    text: string;
    found: GuardedVerbMatch;
    tracks: readonly TrackRef[];
    laterTrackControlIntent: RegExp;
    mutedComplement: RegExp;
}): string {
    const { text, found, tracks, laterTrackControlIntent, mutedComplement } = input;
    const { match, closedEnd } = found;
    const afterGerund = match.index + match[0].length;
    const afterGerundText = text.slice(afterGerund);
    if (mutedComplement.test(afterGerundText)) {
        return text;
    }
    if (closedEnd !== undefined) {
        return sliceThroughLaterTrackControlIntent({
            text,
            startIndex: match.index,
            searchFrom: closedEnd,
            laterTrackControlIntent,
            keepRemainderWhenNoLaterIntent: true,
        });
    }
    const unchanged = /\bunchanged\b/iu.exec(afterGerundText);
    if (unchanged) {
        return sliceThroughLaterTrackControlIntent({
            text,
            startIndex: match.index,
            searchFrom: afterGerund + unchanged.index + unchanged[0].length,
            laterTrackControlIntent,
            keepRemainderWhenNoLaterIntent: true,
        });
    }
    return stripLeadingProtectionSpan({ text, match, tracks, laterTrackControlIntent, mutedComplement });
}

function stripTrackControlProtectionSpans(text: string, tracks: readonly TrackRef[]): string {
    const laterTrackControlIntent = /\b(?:mute|unmute|solo|unsolo)\b/iu;
    const mutedComplement = /\b(?:muted|unmuted|soloed|unsoloed)\b/iu;
    const gerund = findGuardedVerbMatch(text, GERUND_PROTECTION_VERB_GLOBAL);
    let withoutGerund = text;
    if (gerund !== null) {
        withoutGerund = stripGerundProtectionSpan({
            text,
            found: gerund,
            tracks,
            laterTrackControlIntent,
            mutedComplement,
        });
    }
    const finite = findGuardedVerbMatch(withoutGerund, FINITE_PROTECTION_VERB_GLOBAL);
    if (finite === null) {
        return withoutGerund;
    }
    if (finite.closedEnd !== undefined) {
        return sliceThroughLaterTrackControlIntent({
            text: withoutGerund,
            startIndex: finite.match.index,
            searchFrom: finite.closedEnd,
            laterTrackControlIntent,
            keepRemainderWhenNoLaterIntent: true,
        });
    }
    const afterLeave = finite.match.index + finite.match[0].length;
    const unchanged = /\bunchanged\b/iu.exec(withoutGerund.slice(afterLeave));
    if (unchanged) {
        return sliceThroughLaterTrackControlIntent({
            text: withoutGerund,
            startIndex: finite.match.index,
            searchFrom: afterLeave + unchanged.index + unchanged[0].length,
            laterTrackControlIntent,
            keepRemainderWhenNoLaterIntent: true,
        });
    }
    return stripLeadingProtectionSpan({
        text: withoutGerund,
        match: finite.match,
        tracks,
        laterTrackControlIntent,
        mutedComplement,
    });
}

export const trackControlProtectionSpans = {
    isTrackControlProtectionVerb,
    isTrackControlProtectionQualifier,
    stripTrackControlProtectionSpans,
} as const;
