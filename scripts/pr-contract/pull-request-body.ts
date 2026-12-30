import { fail } from './shared.ts';

/** The headings a body must carry to merge: every heading the template defines. */
export const REQUIRED_BODY_HEADINGS = [
    '### 🎯 What does this PR do?',
    '### 🧪 How to test',
    '### 📌 Related issues & additional notes',
] as const;

/** Retired Screenshots heading kept only to read and bound legacy bodies during recomposition. */
const RETIRED_SCREENSHOTS_HEADING = '### 🖼️ Screenshots';

/** Pre-rename Related heading accepted once when reading legacy bodies; writes stay canonical. */
const LEGACY_RELATED_HEADING = '### 📌 Related tickets & additional notes';

/** Every heading that ends the section above it, including retired and pre-rename headings. */
const SECTION_BOUNDARY_HEADINGS = [
    ...REQUIRED_BODY_HEADINGS,
    RETIRED_SCREENSHOTS_HEADING,
    LEGACY_RELATED_HEADING,
] as const;

export const PULL_REQUEST_BODY_BYTE_LIMIT = 4_000;

export type RequiredBodyHeading = (typeof REQUIRED_BODY_HEADINGS)[number];

/** Where each required heading sits in a body. A negative index means the heading is absent. */
type LocatedSection = { heading: RequiredBodyHeading; index: number };

function locateRequiredSections(body: string): LocatedSection[] {
    return REQUIRED_BODY_HEADINGS.map((heading) => ({ heading, index: body.indexOf(heading) }));
}

/**
 * Where a section's content stops: the next boundary heading that actually appears after it, or
 * the end of the body when none does.
 */
function sectionContentEnd(body: string, contentStart: number): number {
    const boundaries = SECTION_BOUNDARY_HEADINGS.map((heading) => body.indexOf(heading, contentStart)).filter(
        (index) => index >= 0
    );
    return boundaries.length === 0 ? body.length : Math.min(...boundaries);
}

function requiredSectionFromBody(body: string, heading: RequiredBodyHeading): string {
    const headingIndex = body.indexOf(heading);
    if (headingIndex < 0) {
        fail(`pull-request body is missing: ${heading}`);
    }
    const contentStart = headingIndex + heading.length;
    if (body.includes(heading, contentStart)) {
        fail(`pull-request body duplicates: ${heading}`);
    }
    const content = body.slice(contentStart, sectionContentEnd(body, contentStart)).trim();
    if (content === '') {
        fail(`pull-request body section is empty: ${heading}`);
    }
    return content;
}

export function whatFromBody(body: string): string {
    return requiredSectionFromBody(body, REQUIRED_BODY_HEADINGS[0]);
}

export function howToTestFromBody(body: string): string {
    return requiredSectionFromBody(body, REQUIRED_BODY_HEADINGS[1]);
}

function foldedPhrase(text: string): string {
    return text.trim().replaceAll(/\s+/g, ' ').toLowerCase();
}

function conventionalRemainder(title: string): string {
    const separator = title.indexOf(': ');
    return separator < 0 ? title : title.slice(separator + 2);
}

function whatRepeatsTitle(what: string, title: string): boolean {
    const foldedWhat = foldedPhrase(what);
    return foldedWhat === foldedPhrase(title) || foldedWhat === foldedPhrase(conventionalRemainder(title));
}

/**
 * A missing heading and an empty section are two different failures, so they are diagnosed in two
 * separate passes and never share a message. Deriving one section's end from the *next* heading's
 * position — the only way to know where its content stops — means an absent later heading makes the
 * current section look unterminated. Judging presence first, across every required heading, is what
 * keeps that from being reported as the preceding section being empty: a body whose How-to-test
 * heading was never written is missing How-to-test, not missing a What-does-this-do section that is
 * sitting right there, full.
 */
export function assertPullRequestBody(body: string, label: string, title?: string): void {
    if (Buffer.byteLength(body, 'utf8') > PULL_REQUEST_BODY_BYTE_LIMIT) {
        fail(`${label} exceeds 4000 bytes`);
    }
    const sections = locateRequiredSections(body);
    const absent = sections.find((section) => section.index < 0);
    if (absent !== undefined) {
        fail(`${label} is missing: ${absent.heading}`);
    }
    for (const [position, section] of sections.entries()) {
        const previous = sections[position - 1];
        if (previous !== undefined && section.index <= previous.index) {
            fail(`${label} sections are out of order`);
        }
    }
    for (const section of sections) {
        const contentStart = section.index + section.heading.length;
        if (body.includes(section.heading, contentStart)) {
            fail(`${label} duplicates: ${section.heading}`);
        }
        const contentEnd = sectionContentEnd(body, contentStart);
        if (body.slice(contentStart, contentEnd).trim() === '') {
            fail(`${label} section is empty: ${section.heading}`);
        }
    }
    if (title !== undefined && whatRepeatsTitle(whatFromBody(body), title)) {
        fail(`${label} What section repeats the title`);
    }
}

export const ISSUE_NUMBER_PATTERN = /^[1-9][0-9]*$/;

export const NO_RELATED_TICKETS = 'None.';

export type IssueRelationship = 'closes' | 'relates';

export type CanonicalIssueReference = {
    issue: number;
    relationship: IssueRelationship;
};

/**
 * A closing keyword followed by `#N`, `owner/repo#N`, or a full GitHub issue or pull-request URL;
 * GitHub links and closes on the URL form as well, so detection must see it to fail closed.
 */
export const CLOSING_REFERENCE_PATTERN =
    /\b(?:close(?:s|d)?|fix(?:es|ed)?|resolve(?:s|d)?):?\s+(?:#([1-9][0-9]*)|([\w.-]+\/[\w.-]+)#([1-9][0-9]*)|https?:\/\/(?:www\.)?github\.com\/([\w.-]+\/[\w.-]+)\/(issues|pull)\/([1-9][0-9]*))\b/gi;
const CLOSING_RELATIONSHIP_PATTERN =
    /^(?:close(?:s|d)?|fix(?:es|ed)?|resolve(?:s|d)?):?\s+(?:#([1-9][0-9]*)|([\w.-]+\/[\w.-]+)#([1-9][0-9]*))$/i;
const RELATED_RELATIONSHIP_PATTERN = /^Related #([1-9][0-9]*)$/;
const CANONICAL_CLOSING_RELATIONSHIP_PATTERN = /^Closes (?:#([1-9][0-9]*)|([\w.-]+\/[\w.-]+)#([1-9][0-9]*))$/;
type ClosingReference = { issue: string; repository?: string };
type IssueReference = ClosingReference & { label: 'Closes' | 'Related' };

function referencesIssue(reference: ClosingReference, issue: number, repository: string | undefined): boolean {
    return (
        reference.issue === String(issue) &&
        (reference.repository === undefined ||
            (repository !== undefined && reference.repository.toLowerCase() === repository.toLowerCase()))
    );
}

/**
 * The issue a closing phrase names. A pull-request URL names no issue, so it never counts as the
 * expected reference; a URL always carries its repository, so it counts only in the same one.
 */
function closingReference(match: RegExpMatchArray): ClosingReference | undefined {
    const [, shortIssue, qualifiedRepository, qualifiedIssue, urlRepository, urlKind, urlIssue] = match;
    if (shortIssue !== undefined) {
        return { issue: shortIssue };
    }
    if (qualifiedIssue !== undefined) {
        return { repository: qualifiedRepository, issue: qualifiedIssue };
    }
    if (urlKind?.toLowerCase() === 'issues' && urlIssue !== undefined) {
        return { repository: urlRepository, issue: urlIssue };
    }
    return undefined;
}

export function assertIssueClosingReferences(
    body: string,
    issue: number | undefined,
    relationship: IssueRelationship | undefined,
    repository?: string
): void {
    const matches = [...body.matchAll(CLOSING_REFERENCE_PATTERN)];
    const expected = relationship === 'closes' ? issue : undefined;
    const unexpectedPhrases: string[] = [];
    let matchedExpected = false;

    for (const match of matches) {
        const reference = closingReference(match);
        if (
            reference !== undefined &&
            expected !== undefined &&
            !matchedExpected &&
            referencesIssue(reference, expected, repository)
        ) {
            matchedExpected = true;
        } else {
            unexpectedPhrases.push(match[0]);
        }
    }

    if (unexpectedPhrases.length > 0 || (expected !== undefined && !matchedExpected)) {
        const phrases = unexpectedPhrases.map((phrase) => `"${phrase}"`).join(', ');
        const phraseDetail = phrases.length > 0 ? ` (${phrases})` : '';
        fail(
            `pull-request body contains unexpected issue-closing references${phraseDetail}. ` +
                'GitHub closing keywords (close, fix, resolve #<issue>) in pull-request descriptions auto-close issues on merge; ' +
                'remove the keyword from prose or rephrase.'
        );
    }
}

function relatedSectionContent(body: string): string {
    const heading = REQUIRED_BODY_HEADINGS.at(-1);
    if (heading === undefined) {
        fail('pull-request body must contain exactly one Related issues section');
    }
    const legacyCount = body.split(LEGACY_RELATED_HEADING).length - 1;
    const headingIndex = body.indexOf(heading);
    let contentStart: number;
    if (headingIndex >= 0) {
        if (headingIndex !== body.lastIndexOf(heading) || legacyCount > 0) {
            fail('pull-request body must contain exactly one Related issues section');
        }
        contentStart = headingIndex + heading.length;
    } else {
        const legacyIndex = body.indexOf(LEGACY_RELATED_HEADING);
        if (legacyIndex < 0 || legacyIndex !== body.lastIndexOf(LEGACY_RELATED_HEADING)) {
            fail('pull-request body must contain exactly one Related issues section');
        }
        contentStart = legacyIndex + LEGACY_RELATED_HEADING.length;
    }
    if (sectionContentEnd(body, contentStart) < body.length) {
        fail('pull-request body contains unsupported content after Related issues section');
    }
    return body.slice(contentStart);
}

function relatedTicketLines(body: string): string[] {
    return relatedSectionContent(body)
        .trim()
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== '');
}

export function trimBlankEdgeLines(lines: string[]): string[] {
    let start = 0;
    while (start < lines.length && (lines[start]?.trim() ?? '') === '') {
        start += 1;
    }
    let end = lines.length;
    while (end > start && (lines[end - 1]?.trim() ?? '') === '') {
        end -= 1;
    }
    return lines.slice(start, end);
}

function nextCodeFence(trimmed: string, active: string | undefined): string | undefined {
    if (active === undefined) {
        const open = /^(?:(`{3,})(?!.*`)|(~{3,}))/.exec(trimmed);
        return open?.[1] ?? open?.[2];
    }
    const close = /^(`{3,}|~{3,})$/.exec(trimmed)?.[1];
    if (close !== undefined && close[0] === active[0] && close.length >= active.length) {
        return undefined;
    }
    return active;
}

function isStrippedRelationshipLine(trimmedLine: string, issue: number, repository: string | undefined): boolean {
    if (RELATED_RELATIONSHIP_PATTERN.test(trimmedLine)) {
        return true;
    }
    const closing = CLOSING_RELATIONSHIP_PATTERN.exec(trimmedLine);
    if (closing === null) {
        return false;
    }
    return referencesIssue({ repository: closing[2], issue: closing[1] ?? closing[3] ?? '' }, issue, repository);
}

function assertSupportedLegacyStructure(body: string): void {
    const present = SECTION_BOUNDARY_HEADINGS.map((heading) => ({ heading, index: body.indexOf(heading) })).filter(
        (entry) => entry.index >= 0
    );
    const earliest = present.sort((a, b) => a.index - b.index)[0];
    if (earliest !== undefined && earliest.index > 0 && body.slice(0, earliest.index).trim() !== '') {
        fail(
            `existing pull-request body contains unsupported preamble before ${earliest.heading}; ` +
                'move it into a section or PR comment before retrying'
        );
    }
    const screenshotsIndex = body.indexOf(RETIRED_SCREENSHOTS_HEADING);
    if (screenshotsIndex < 0) {
        return;
    }
    const contentStart = screenshotsIndex + RETIRED_SCREENSHOTS_HEADING.length;
    if (body.includes(RETIRED_SCREENSHOTS_HEADING, contentStart)) {
        fail(`existing pull-request body duplicates: ${RETIRED_SCREENSHOTS_HEADING}`);
    }
    const content = body.slice(contentStart, sectionContentEnd(body, contentStart)).trim();
    if (content !== '' && content.toLowerCase() !== NO_RELATED_TICKETS.toLowerCase()) {
        fail(
            `existing pull-request body has content under retired ${RETIRED_SCREENSHOTS_HEADING}; ` +
                'move it into --test or a PR comment before retrying'
        );
    }
}

export function additionalNotesFromBody(
    body: string,
    issue: number | undefined,
    repository?: string
): string | undefined {
    assertSupportedLegacyStructure(body);
    const kept: string[] = [];
    let afterStripped = false;
    let seenNonEmptyLine = false;
    let codeFence: string | undefined;
    for (const line of relatedSectionContent(body).split(/\r?\n/)) {
        const trimmed = line.trim();
        const updatedFence = nextCodeFence(trimmed, codeFence);
        const insideFence = updatedFence !== codeFence || codeFence !== undefined;
        codeFence = updatedFence;
        let shouldStrip = false;
        if (!insideFence) {
            if (issue === undefined) {
                shouldStrip = !seenNonEmptyLine && trimmed === NO_RELATED_TICKETS;
            } else {
                shouldStrip = isStrippedRelationshipLine(trimmed, issue, repository);
            }
        }
        if (trimmed !== '') {
            seenNonEmptyLine = true;
        }
        if (shouldStrip) {
            afterStripped = true;
            continue;
        }
        if (trimmed === '' && afterStripped && (kept.at(-1)?.trim() ?? '') === '') {
            afterStripped = false;
            continue;
        }
        kept.push(line);
        afterStripped = false;
    }
    const notes = trimBlankEdgeLines(kept);
    return notes.length === 0 ? undefined : notes.join('\n');
}

export function canonicalIssueReferenceFromBody(body: string, repository: string): CanonicalIssueReference | undefined {
    const lines = relatedTicketLines(body);
    if (lines[0] === NO_RELATED_TICKETS) {
        if (
            lines.some(
                (line) => CANONICAL_CLOSING_RELATIONSHIP_PATTERN.test(line) || RELATED_RELATIONSHIP_PATTERN.test(line)
            )
        ) {
            fail('pull-request body cannot combine None. with an issue relationship');
        }
        assertIssueClosingReferences(body, undefined, undefined, repository);
        return undefined;
    }

    const references = lines.flatMap<ClosingReference & { relationship: IssueRelationship }>((line) => {
        const closing = CANONICAL_CLOSING_RELATIONSHIP_PATTERN.exec(line);
        if (closing !== null) {
            return [
                {
                    relationship: 'closes',
                    repository: closing[2],
                    issue: closing[1] ?? closing[3] ?? '',
                },
            ];
        }
        const related = RELATED_RELATIONSHIP_PATTERN.exec(line);
        return related === null ? [] : [{ relationship: 'relates', issue: related[1] ?? '' }];
    });
    const reference = references[0];
    if (references.length !== 1 || reference === undefined || lines.includes(NO_RELATED_TICKETS)) {
        fail('pull-request body must contain exactly one canonical issue relationship or None.');
    }
    if (reference.repository !== undefined && reference.repository.toLowerCase() !== repository.toLowerCase()) {
        fail(`pull-request body issue relationship must target ${repository}`);
    }
    const issue = Number(reference.issue);
    if (!Number.isSafeInteger(issue) || issue <= 0) {
        fail('pull-request body issue relationship must use a safe positive integer');
    }
    assertIssueClosingReferences(body, issue, reference.relationship, repository);
    return { issue, relationship: reference.relationship };
}

/** The relationship lines that name `issue`, ignoring lines that relate the body to other issues. */
function relationshipsForIssue(
    relationships: IssueReference[],
    issue: number,
    repository: string | undefined
): IssueReference[] {
    return relationships.filter((reference) => referencesIssue(reference, issue, repository));
}

export function issueRelationshipFromBody(
    body: string,
    issue: number | undefined,
    repository?: string
): IssueRelationship | undefined {
    const lines = relatedTicketLines(body);
    const relationships = lines.flatMap<IssueReference>((line) => {
        const closing = CLOSING_RELATIONSHIP_PATTERN.exec(line);
        if (closing !== null) {
            return [
                {
                    label: 'Closes',
                    repository: closing[2],
                    issue: closing[1] ?? closing[3] ?? '',
                },
            ];
        }
        const related = RELATED_RELATIONSHIP_PATTERN.exec(line);
        return related === null ? [] : [{ label: 'Related', issue: related[1] ?? '' }];
    });
    if (issue === undefined) {
        if (lines[0] !== NO_RELATED_TICKETS || relationships.length > 0) {
            fail('issueless pull-request body must start its Related issues section with None.');
        }
        assertIssueClosingReferences(body, issue, undefined, repository);
        return undefined;
    }
    const matching = relationshipsForIssue(relationships, issue, repository);
    const existing = matching[0];
    if (matching.length !== 1 || existing === undefined || lines.includes(NO_RELATED_TICKETS)) {
        fail(`pull-request body must contain exactly one relationship to #${issue}`);
    }
    const relationship = existing.label === 'Closes' ? 'closes' : 'relates';
    assertIssueClosingReferences(body, issue, relationship, repository);
    return relationship;
}

export function isIssueArgument(value: string): boolean {
    return ISSUE_NUMBER_PATTERN.test(value);
}

export function assertIssueNumber(value: string, usage: string): number {
    if (!isIssueArgument(value)) {
        fail(usage);
    }
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number <= 0) {
        fail(usage);
    }
    return number;
}
