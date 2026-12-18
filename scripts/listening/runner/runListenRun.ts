import { describeError } from './harnessError';
import { parseRunnerArgs, worstExitCode } from './runnerArgs';
import { runScenarioFile } from './runScenario';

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
        }
        return worstExitCode(codes);
    } catch (error) {
        console.error(describeError(error));
        return 2;
    }
}
