import { fail } from './prContract.ts';

export const DELIVER_USAGE = [
    'Usage:',
    '  pnpm deliver <pr-number>',
    '  pnpm deliver <pr-number> (already-merged recovery)',
    '  pnpm deliver --recover-lock <pr-number> --owner <owner-oid>',
].join('\n');

export type DeliverCliArgs = {
    number?: number;
    recoverLockArgs?: string[];
    help: boolean;
};

export function parseCliArgs(args: string[]): DeliverCliArgs {
    if (args[0] === '--help') {
        if (args.length !== 1) {
            fail('--help takes no other arguments');
        }
        return { help: true };
    }
    if (args[0] === '--recover-lock') {
        return { help: false, recoverLockArgs: args.slice(1) };
    }
    const number = Number(args[0]);
    if (!Number.isSafeInteger(number) || number <= 0) {
        fail(DELIVER_USAGE);
    }
    if (args.length === 1) {
        return { number, help: false };
    }
    return fail('unknown delivery option; use pnpm deliver --help');
}
