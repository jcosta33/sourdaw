const { renameSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

function mark(directory, stage) {
    try {
        const temporary = join(directory, `${stage}.tmp`);
        writeFileSync(temporary, String(Date.now()), { flag: 'wx', mode: 0o600 });
        renameSync(temporary, join(directory, stage));
        return true;
    } catch {
        try {
            writeFileSync(join(directory, 'trace-write-error'), String(Date.now()), { flag: 'wx', mode: 0o600 });
        } catch {
            return false;
        }
        return false;
    }
}

module.exports = { mark };
