import { assertTrustedImportClosure, resolvePrimaryRoot } from '../githubAppIdentity.ts';
import { snapshotImportSpecifiers } from '../trusted-github/import-scan.ts';

import { fail } from './contracts.ts';
import { removeLane } from './removal.ts';
import { shellPort } from './shell.ts';
import { parseStrandArgs, strandLane } from './strand.ts';
import { resolveLaneTarget } from './targets.ts';

export function runLaneRemovalCli(args: string[], rootEntryPath: string): number {
    try {
        if (args[0] === '--help' && args.length === 1) {
            console.log(
                [
                    'Usage: node scripts/removeLane.ts <worktree-path>',
                    '       pnpm lane:strand <worktree-path> --reason "<why this lane is being abandoned>"',
                    '',
                    'Removes a spent agent worktree (clean, idle, unlocked or author-locked, holding one PR merged or superseded into main).',
                    'If native removal drops registration while leaving an author-locked branch lane or owned detached review lane behind, retry pnpm lane:remove <path>.',
                    '--strand pins unlanded work at refs/sourdaw/strands/<lane>, records a receipt under .agents/lane-strands/,',
                    'removes the worktree, and deletes the branch; differing heads for an existing receipt or ref are refused.',
                ].join('\n')
            );
            return 0;
        }
        const cwd = process.cwd();
        const assertTrusted = () => assertTrustedImportClosure(rootEntryPath, cwd, snapshotImportSpecifiers);
        if (args[0] === '--strand') {
            const parsed = parseStrandArgs(args);
            assertTrusted();
            const primaryRoot = resolvePrimaryRoot();
            strandLane(resolveLaneTarget(parsed.target, primaryRoot), parsed.reason, shellPort());
            return 0;
        }
        if (args.length !== 1 || args[0] === undefined || args[0].startsWith('--')) {
            fail('usage: node scripts/removeLane.ts <worktree-path>');
        }
        assertTrusted();
        const primaryRoot = resolvePrimaryRoot();
        removeLane(resolveLaneTarget(args[0], primaryRoot), shellPort());
        return 0;
    } catch (error) {
        console.error(error instanceof Error ? error.message : error);
        return 1;
    }
}
