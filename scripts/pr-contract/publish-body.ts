import {
    NO_RELATED_TICKETS,
    PULL_REQUEST_BODY_BYTE_LIMIT,
    assertIssueClosingReferences,
    assertPullRequestBody,
    canonicalIssueReferenceFromBody,
    trimBlankEdgeLines,
    type IssueRelationship,
} from './pull-request-body.ts';
import { fail } from './shared.ts';

export function composePublishBody(
    issue: number | undefined,
    title: string,
    summary: string,
    testInstructions: string,
    relationship: IssueRelationship = 'closes',
    additionalNotes?: string
): string {
    const what = summary.replaceAll('\r\n', '\n').trim();
    if (what === '') {
        fail('pull-request What section is empty');
    }
    const howToTest = testInstructions.replaceAll('\r\n', '\n').trim();
    if (howToTest === '') {
        fail('pull-request How to test instructions are empty');
    }
    const relatedTickets =
        issue === undefined ? NO_RELATED_TICKETS : `${relationship === 'closes' ? 'Closes' : 'Related'} #${issue}`;
    let notes = '';
    if (additionalNotes !== undefined) {
        notes = trimBlankEdgeLines(additionalNotes.split(/\r?\n/)).join('\n');
    }
    const relatedSection = notes === '' ? relatedTickets : `${relatedTickets}\n\n${notes}`;
    const body = `### 🎯 What does this PR do?
${what}

### 🧪 How to test
${howToTest}

### 📌 Related issues & additional notes
${relatedSection}
`;
    const byteLength = Buffer.byteLength(body, 'utf8');
    if (notes !== '' && byteLength > PULL_REQUEST_BODY_BYTE_LIMIT) {
        fail(
            `pull-request body exceeds ${PULL_REQUEST_BODY_BYTE_LIMIT} bytes (${byteLength} bytes) while preserving ` +
                'existing Related issues & additional notes; shorten --summary/--test or move lengthy notes into ' +
                'a PR comment and trim the PR body before retrying'
        );
    }
    assertPullRequestBody(body, 'pull-request body', title);
    assertIssueClosingReferences(body, issue, issue === undefined ? undefined : relationship);
    if (issue !== undefined && !body.includes(`${relationship === 'closes' ? 'Closes' : 'Related'} #${issue}`)) {
        fail(`pull-request body is missing ${relationship === 'closes' ? 'Closes' : 'Related'} #<issue-number>`);
    }
    canonicalIssueReferenceFromBody(body, '');
    return body;
}
