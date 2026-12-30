import { fail } from './shared.ts';

/** Shared supersession receipt contract written by `pr:supersede` and read by removal and pruning. */
export type ParsedSupersessionReceipt = { replacement: number; head?: string };
export function supersessionCommentBody(replacement: number, head?: string): string {
    if (head === undefined) {
        return `Superseded by #${replacement}.`;
    }
    if (!/^[0-9a-f]{40}$/.test(head)) {
        fail(`supersession receipt head ${head} must be a 40-hex commit SHA`);
    }
    return `Superseded by #${replacement} at ${head}.`;
}
const SUPERSESSION_COMMENT_PATTERN = /^Superseded by #([1-9][0-9]*)(?: at ([0-9a-f]{40}))?\.$/;
export function parseSupersessionReceipt(body: string): ParsedSupersessionReceipt | undefined {
    const match = SUPERSESSION_COMMENT_PATTERN.exec(body);
    const replacement = match?.[1] === undefined ? Number.NaN : Number(match[1]);
    if (!Number.isSafeInteger(replacement) || replacement <= 0) {
        return undefined;
    }
    return match?.[2] === undefined ? { replacement } : { replacement, head: match[2] };
}
export function supersessionReplacement(body: string): number | undefined {
    return parseSupersessionReceipt(body)?.replacement;
}
