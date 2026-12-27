import { runListenRun } from './listening/runner/runListenRun';

// Exit codes: 0 every expectation passed, 1 an expectation failed, 2 harness or setup failure.
process.exitCode = await runListenRun(process.argv.slice(2));
