import { fail, PULL_REQUEST_BODY_BYTE_LIMIT } from './prContract.ts';

// Match Markdown code spans first so a literal example does not become an attachment.
const SCREENSHOT_MARKUP =
    /(?<!`)(`+)(?!`)[^\r\n]*?\1(?!`)|(?<!\\)!\[(?:((?:\\[^\r\n]|[^\]\\\r\n])*)\]\(([^)\r\n]*)\))?|<img(?=[\s/>])/gi;
const MARKDOWN_LINK_DESTINATION = /\]\([^)\r\n]*\)/g;
const GITHUB_ATTACHMENT_URL =
    /^https:\/\/github\.com\/user-attachments\/assets\/[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/;
const LEADING_LIST_MARKER = /^(?:[-*•]\s+|[0-9]+[.)]\s+|[a-z][.)]\s+)/i;

/**
 * Validate structural properties of `--test`: byte length, GitHub attachment URLs on any inline
 * screenshot markup, and that written steps remain when screenshots are stripped.
 */
export function assertValidTestInstructions(text: string): void {
    if (Buffer.byteLength(text, 'utf8') > PULL_REQUEST_BODY_BYTE_LIMIT) {
        fail(`pull-request --test exceeds the ${PULL_REQUEST_BODY_BYTE_LIMIT}-byte pull-request body limit`);
    }
    const writtenSteps = text.replaceAll(
        SCREENSHOT_MARKUP,
        (markup, codeDelimiter: string | undefined, alt: string | undefined, destination: string | undefined) => {
            if (codeDelimiter !== undefined) {
                return markup;
            }
            if (!alt?.trim() || destination === undefined || !GITHUB_ATTACHMENT_URL.test(destination)) {
                fail('pull-request --test screenshots must use ![alt text](GitHub attachment URL)');
            }
            return ' ';
        }
    );
    if (writtenSteps !== text) {
        const hasWrittenStep = writtenSteps
            .replaceAll(MARKDOWN_LINK_DESTINATION, ']')
            .split(/\r?\n/)
            .some((line) => /\p{L}/u.test(line.trimStart().replace(LEADING_LIST_MARKER, '')));
        if (!hasWrittenStep) {
            fail('pull-request --test screenshots must accompany written test steps and their expected result');
        }
    }
}
