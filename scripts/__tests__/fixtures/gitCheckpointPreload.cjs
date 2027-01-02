const childProcess = require('node:child_process');
const { appendFileSync } = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');

function record(event) {
    appendFileSync(process.env.CHECKPOINT_LAUNCH_LOG, JSON.stringify(event) + '\n');
}

const originalSpawn = childProcess.ChildProcess.prototype.spawn;
childProcess.ChildProcess.prototype.spawn = function (options) {
    record({ kind: 'spawn', file: options.file, args: options.args });
    if (options.file !== 'git') {
        throw new Error(`Unexpected checkpoint child: ${options.file}`);
    }
    this.once('close', (code, signal) => record({ kind: 'close', code, signal }));
    return originalSpawn.call(this, options);
};

for (const name of ['spawnSync', 'execSync', 'execFileSync', 'exec', 'execFile', 'fork']) {
    childProcess[name] = function () {
        record({ kind: 'unexpected', name });
        throw new Error(`Unexpected checkpoint launch: ${name}`);
    };
}
syncBuiltinESMExports();
