#!/usr/bin/env node
import { fileURLToPath } from 'node:url';

import { runSupersedePullRequestCliAtEntry } from './supersede-pr/cli.ts';

export type { StaleLineageRecovery, SupersedePullRequestArgs } from './supersedeStaleLineageRecovery.ts';
export type { MarkerSpec, SupersessionParentBinding } from './supersede-pr/contracts.ts';
export { parseSupersedePullRequestArgs } from './supersede-pr/cli.ts';
export { readFindingLineageFile } from './supersede-pr/lineage.ts';
export { parseSupersessionParentBinding, renderSupersessionParentBinding } from './supersede-pr/parent-binding.ts';
export { inspectNativeParentCompletion } from './supersede-pr/stacked-proof.ts';
export {
    closePullRequestWithMarkers,
    serializedPullRequestClosure,
    serializedSupersedePullRequest,
    supersedePullRequest,
} from './supersede-pr/operation.ts';
export { assertCompletedClosureWithMarkers, closureMarkerIds } from './supersede-pr/markers.ts';

export async function runSupersedePullRequestCli(args: string[]): Promise<number> {
    return runSupersedePullRequestCliAtEntry(args, fileURLToPath(import.meta.url));
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
    void runSupersedePullRequestCli(process.argv.slice(2)).then(
        (code) => process.exit(code),
        (error: unknown) => {
            console.error(error instanceof Error ? error.message : error);
            process.exit(1);
        }
    );
}
