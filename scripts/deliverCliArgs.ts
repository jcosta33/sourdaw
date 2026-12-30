import {
    MANUAL_TEST_REPORT_PROMPT,
    parseManualTestReport,
    type ManualTestReport,
} from './deliveryReceipt.ts';
import { fail } from './prContract.ts';

export const DELIVER_USAGE = [
    'Usage:',
    '  pnpm deliver <pr-number> --manual-test-report <json>',
    '  pnpm deliver <pr-number> (already-merged recovery)',
    '  pnpm deliver --recover-lock <pr-number> --owner <owner-oid>',
    '',
    MANUAL_TEST_REPORT_PROMPT,
].join('\n');

export type DeliverCliArgs = {
    number?: number;
    recoverLockArgs?: string[];
    help: boolean;
    manualTestReport?: ManualTestReport;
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
    if (args[1] !== '--manual-test-report') {
        fail('unknown delivery option; use pnpm deliver --help');
    }
    if (args.length !== 3 || args[2] === undefined) {
        fail('--manual-test-report requires one JSON argument');
    }
    const manualTestReport = parseManualTestReport(args[2]);
    if (!/^[0-9a-f]{40}$/u.test(manualTestReport.head)) {
        fail('manual test report requires the full lowercase reviewed head SHA');
    }
    return { number, help: false, manualTestReport };
}
