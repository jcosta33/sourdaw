import { spawn } from 'node:child_process';
import { constants } from 'node:os';

const args = process.argv.slice(2);

if (args[0] !== 'add' && args[0] !== 'commit') {
    console.error('Usage: node scripts/gitCheckpoint.ts add|commit [git arguments]');
    process.exitCode = 2;
} else {
    const child = spawn('git', args, { stdio: 'inherit' });
    let spawnFailed = false;

    child.on('error', (error) => {
        spawnFailed = true;
        console.error(`checkpoint: ${error.message}`);
        process.exitCode = 1;
    });

    child.on('close', (code, signal) => {
        if (spawnFailed) {
            return;
        }

        if (code !== null) {
            process.exitCode = code;
        } else if (signal) {
            process.exitCode = 128 + constants.signals[signal];
        } else {
            process.exitCode = 1;
        }
    });
}
