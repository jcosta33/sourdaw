import { assertNever, describeError } from './harnessError';
import { RESTORE_COMMAND } from './pendingRestore';
import { parseRunnerArgs, worstExitCode } from './runnerArgs';
import { runScenarioFile } from './runScenario';

import type { OutputStop } from './runRecord';

/** What the user must do next, by the way the output was left. */
function stopHeadline(stop: OutputStop): string {
    switch (stop) {
        case 'held':
            return `The default output is held on BlackHole; the remaining scenarios were not run. Once the app's processes are gone, run \`${RESTORE_COMMAND}\`; if that refuses, reset the output by hand.`;
        case 'not-confirmed-held':
            return `The default output is not confirmed held on BlackHole and may be audible: mute it. The remaining scenarios were not run. Once the app's processes are gone, run \`${RESTORE_COMMAND}\`; if that refuses, reset the output by hand.`;
        case 'manual-reset':
            return `The default output already reads BlackHole and no pending-restore record says what to restore; the remaining scenarios were not run. Set the real output by hand once no app process of an earlier run is alive, then run again (\`${RESTORE_COMMAND}\` has nothing to restore).`;
        default:
            return assertNever(stop);
    }
}

/** Runs each scenario in turn. Exit 0 all passed, 1 an expectation failed, 2 a harness or setup failure. */
export async function runListenRun(argv: readonly string[]): Promise<0 | 1 | 2> {
    try {
        const args = parseRunnerArgs(argv);
        const codes: (0 | 1 | 2)[] = [];
        for (const scenario of args.scenarios) {
            const outcome = await runScenarioFile(scenario, args.out);
            console.log(
                `${outcome.scenarioId}: exit ${outcome.exitCode}${outcome.failure === null ? '' : ` - ${outcome.failure}`}${outcome.runDir === null ? '' : `\n  ${outcome.runDir}`}`
            );
            codes.push(outcome.exitCode);
            if (outcome.outputStop !== null) {
                // An unconfirmed app tree may still be alive, with its output watch still armed.
                console.error(stopHeadline(outcome.outputStop));
                break;
            }
        }
        return worstExitCode(codes);
    } catch (error) {
        console.error(describeError(error));
        return 2;
    }
}
