import { fail } from './shared.ts';

/** Journal digests retain historical hexadecimal values and tag general-review values. */
export function isReviewPublicationDigest(value: unknown, allowUppercase = false): value is string {
    if (typeof value !== 'string') {
        return false;
    }
    const digest = value.startsWith('general-v1:') ? value.slice('general-v1:'.length) : value;
    return (allowUppercase ? /^[0-9a-f]{64}$/iu : /^[0-9a-f]{64}$/u).test(digest);
}

export type ReviewCommentContent = {
    defect: string;
    consequence: string;
    done: string;
};

export const REVIEW_COMMENT_MAX_BYTES = 600;

const REVIEW_COMMENT_FIELDS = ['defect', 'consequence', 'done'] as const;

// The full ECMAScript LineTerminator set: LF, CR, U+2028 LINE SEPARATOR, U+2029 PARAGRAPH
// SEPARATOR. Written as escapes rather than the literal characters, which render as an
// invisible trap in most editors — indistinguishable from a plain space.
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/;

// A terminal mark followed by any number of closing quotes or brackets still ends the field: a
// quoted sentence like `It says "do X."` must not gain a second, stray period after the quote.
const TERMINAL_PUNCTUATION = /[.?!…][)\]}'"’”]*$/;

/**
 * Appends a period unless the field already ends in terminal punctuation (`.`, `?`, `!`, or `…`),
 * optionally followed by closing quotes or brackets — a question stays a question, and a field that
 * closes a quotation does not get a second period stacked after it.
 */
function normalizedReviewCommentField(value: string): string {
    return TERMINAL_PUNCTUATION.test(value) ? value : `${value}.`;
}

/**
 * The JSON parsing boundary already validates each field as a string, so repeating that check here
 * would be dead code. `context` lets a caller parsing a larger document fold that document's
 * location into a failure without this function knowing anything about documents.
 */
export function composeReviewCommentBody(content: ReviewCommentContent, context = 'review comment'): string {
    for (const field of REVIEW_COMMENT_FIELDS) {
        const value = content[field];
        if (value.trim() === '') {
            fail(`${context} ${field} is empty`);
        }
        if (value.trim() !== value) {
            fail(`${context} ${field} has leading or trailing whitespace`);
        }
        if (LINE_TERMINATOR.test(value)) {
            fail(`${context} ${field} must be one line`);
        }
    }
    const body = REVIEW_COMMENT_FIELDS.map((field) => normalizedReviewCommentField(content[field])).join(' ');
    const byteLength = Buffer.byteLength(body, 'utf8');
    if (byteLength > REVIEW_COMMENT_MAX_BYTES) {
        fail(`${context} is ${byteLength} bytes, exceeding the ${REVIEW_COMMENT_MAX_BYTES}-byte limit`);
    }
    return body;
}
