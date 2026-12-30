import { readFileSync } from 'node:fs';

import { parseFindingLineageDocument, type FindingLineage, type LineageFinding } from '../findingLineage.ts';
import { fail } from '../prContract.ts';
import { type SupersedePullRequestPort } from '../supersedePullRequestGh.ts';

import { errorMessage } from './validators.ts';

/**
 * The lineage the orchestrator wrote for this supersession, as either the rendered marker body or the
 * bare JSON object. A file that cannot be read is refused by naming it, and a file whose contents do
 * not parse as a lineage is refused by naming it and the contract problem, so a bad document never
 * reads as an absent one.
 */
export function readFindingLineageFile(path: string): FindingLineage {
    let text: string;
    try {
        text = readFileSync(path, 'utf8');
    } catch (error) {
        return fail(`cannot read finding lineage file ${path}: ${errorMessage(error)}`);
    }
    try {
        return parseFindingLineageDocument(text);
    } catch (error) {
        return fail(`finding lineage file ${path} is not a valid lineage: ${errorMessage(error)}`);
    }
}

export function assertLineageBinding(lineage: FindingLineage, oldNumber: number, replacementNumber: number): void {
    if (lineage.oldPr !== oldNumber) {
        fail(`finding lineage oldPr ${lineage.oldPr} does not match old pull request ${oldNumber}`);
    }
    if (lineage.replacementPr !== replacementNumber) {
        fail(
            `finding lineage replacementPr ${lineage.replacementPr} does not match replacement pull request ${replacementNumber}`
        );
    }
}

/** The findings the old pull request carries: one per live review thread, keyed by its root comment. */
export function lineageFindings(
    number: number,
    port: Pick<SupersedePullRequestPort, 'inspectReviewThreads'>
): LineageFinding[] {
    return port.inspectReviewThreads(number).map((thread) => ({ findingId: thread.rootCommentId, pr: number }));
}

/**
 * The lineage covers the findings read before any mutation. Re-reading the live review threads
 * immediately before the close refuses when that set moved, so a thread added or removed during the
 * transaction cannot let the close record a disposition the lineage never wrote.
 */
export function assertFindingsUnchanged(
    number: number,
    covered: readonly LineageFinding[],
    port: SupersedePullRequestPort
): void {
    const current = lineageFindings(number, port);
    const coveredIds = new Set(covered.map((finding) => finding.findingId));
    const currentIds = new Set(current.map((finding) => finding.findingId));
    const added = current.filter((finding) => !coveredIds.has(finding.findingId)).map((finding) => finding.findingId);
    const removed = covered.filter((finding) => !currentIds.has(finding.findingId)).map((finding) => finding.findingId);
    if (added.length === 0 && removed.length === 0) {
        return;
    }
    fail(
        `PR #${number} finding set changed after finding lineage: added ${formatFindingIds(added)}, removed ${formatFindingIds(removed)}; compensating`
    );
}

function formatFindingIds(ids: readonly string[]): string {
    return ids.length === 0 ? 'none' : ids.join(', ');
}
