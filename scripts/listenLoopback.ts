import { runListenLoopback } from './listening/loopback/runListenLoopback';

// Exit codes: 0 passed within limits, 1 offset/drift limit exceeded, 2 safety refusal, setup, or usage error.
process.exitCode = await runListenLoopback(process.argv.slice(2));
