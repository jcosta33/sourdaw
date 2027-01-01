import { runListenRestore } from './listening/runner/runListenRestore';

// Exit codes: 0 restored, already moved or nothing to restore, 2 refused or a harness failure.
process.exitCode = runListenRestore();
