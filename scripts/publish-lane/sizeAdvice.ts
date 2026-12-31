import { spawnSync } from 'node:child_process';

import {
    FORMAT_DIAGNOSTIC_BYTE_LIMIT,
    formattingGrowthWarnings,
    isFormattingAdvisoryRow,
} from '../formattingSizeAdvisory.ts';
import { tokenFreeGitEnv } from '../githubAppIdentity.ts';
import { measure, SIZE_POLICY } from '../prSizeMeasurement.ts';

export function reportOpeningSize(lane: string, base: string, head: string, git: string): void {
    try {
        const result = measure(base, head, lane, git);
        const { files, added, deleted } = result.categories.production;
        if (!result.productionLines.complete) {
            console.log('Production line evidence is incomplete; binary changes have unknown line counts.');
        }
        if (result.advisory.warn === true) {
            console.log(`PR size warning: ${files} production files, +${added}/-${deleted} lines.`);
            console.log('Consider splitting independent changes.');
        }
        const formattingRows = result.rows;
        const candidateRows = formattingRows.filter(isFormattingAdvisoryRow);
        const objectCandidates = candidateRows.flatMap((row) => [row.old?.oid, row.next?.oid]);
        const objects = objectCandidates.filter((oid): oid is string => oid !== undefined);
        const sizes = readBlobSizes(lane, objects, git);
        const warnings = formattingGrowthWarnings(formattingRows, sizes);
        if (warnings.length > 0) {
            console.log(
                `Formatting diagnostic advisory: ${warnings.join(', ')} exceed the ${FORMAT_DIAGNOSTIC_BYTE_LIMIT} byte suggestion limit.`
            );
        }
    } catch {
        console.log('PR size advisory unavailable. Publication will continue.');
    }
}

export function reportUpdatingSize(
    lane: string,
    base: string,
    previousHead: string,
    proposedHead: string,
    git: string
): void {
    try {
        const previous = measure(base, previousHead, lane, git);
        const proposed = measure(base, proposedHead, lane, git);
        if (previous.mergeBase !== proposed.mergeBase) {
            console.log('PR size advisory unavailable. Publication will continue.');
            return;
        }

        const previousLines = previous.productionLines;
        const proposedLines = proposed.productionLines;
        const lineGrowth =
            previousLines.complete && proposedLines.complete && proposedLines.known > previousLines.known;
        const fileGrowth = proposed.categories.production.files > previous.categories.production.files;
        if (!fileGrowth && (!previousLines.complete || !proposedLines.complete)) {
            console.log('PR size advisory unavailable. Publication will continue.');
            return;
        }

        const reachedWarning =
            proposed.advisory.warn === true || proposed.categories.production.files >= SIZE_POLICY.warnFiles;
        if ((fileGrowth || lineGrowth) && reachedWarning) {
            const counts = proposedLines.complete
                ? `+${proposed.categories.production.added}/-${proposed.categories.production.deleted} lines.`
                : 'line counts incomplete.';
            console.log(
                `PR size warning: existing PR grew to ${proposed.categories.production.files} production files, ${counts}`
            );
            console.log('Consider splitting independent changes.');
        }
    } catch {
        console.log('PR size advisory unavailable. Publication will continue.');
    }
}

function readBlobSizes(cwd: string, objects: string[], git: string): Map<string, number | undefined> {
    const sizes = new Map<string, number | undefined>();
    const uniqueObjects = [...new Set(objects)];
    if (uniqueObjects.length === 0) {
        return sizes;
    }
    for (let index = 0; index < uniqueObjects.length; index += 256) {
        const batch = uniqueObjects.slice(index, index + 256);
        const result = spawnSync(git, ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], {
            cwd,
            env: tokenFreeGitEnv(process.env),
            encoding: 'utf8',
            input: `${batch.join('\n')}\n`,
        });
        if (result.status !== 0) {
            continue;
        }
        for (const line of result.stdout.trim().split(/\r?\n/u)) {
            const [oid, type, rawSize] = line.split(/\s+/u);
            if (oid && type === 'blob') {
                const size = Number(rawSize);
                sizes.set(oid, Number.isSafeInteger(size) && size >= 0 ? size : undefined);
            }
        }
    }
    return sizes;
}

