const { renameSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

function mark(directory, stage) {
    try {
        const temporary = join(directory, `${stage}.tmp`);
        writeFileSync(temporary, String(Date.now()), { flag: 'wx', mode: 0o600 });
        renameSync(temporary, join(directory, stage));
    } catch {
        // Diagnostics must not change fixture admission or lifecycle.
    }
}

module.exports = { mark };
