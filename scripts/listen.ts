import { runListen } from './listening/runListen';

// Exit codes: 0 analysis succeeded (and expectations passed), 1 expectations failed, 2 usage or input error.
process.exitCode = runListen(process.argv.slice(2));
