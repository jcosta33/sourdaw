const { existsSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

function mark(directory, stage, value = String(Date.now())) {
    try {
        const temporary = join(directory, `${stage}.tmp`);
        writeFileSync(temporary, value, { flag: 'wx', mode: 0o600 });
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

function markMonotonic(directory, stage) {
    mark(directory, stage, String(process.hrtime.bigint()));
}

function renameWithTrace(directory, filesystem, ...args) {
    markMonotonic(directory, 'marker-rename-intent');
    const start = process.hrtime.bigint();
    let result = 'return';
    try {
        return filesystem.renameSync(...args);
    } catch (error) {
        result = 'error';
        throw error;
    } finally {
        const end = process.hrtime.bigint();
        mark(directory, 'marker-rename-span', JSON.stringify({ start: String(start), end: String(end), result }));
    }
}

function launchWithTrace(directory, launch) {
    markMonotonic(directory, 'parent-launch-intent');
    const start = process.hrtime.bigint();
    let result = 'return';
    try {
        return launch();
    } catch (error) {
        result = 'error';
        throw error;
    } finally {
        const end = process.hrtime.bigint();
        mark(directory, 'parent-launch-span', JSON.stringify({ start: String(start), end: String(end), result }));
    }
}

function collectMonotonic(directory, baseline) {
    const relative = (value) => {
        if (typeof value !== 'string' || !/^[0-9]{1,24}$/.test(value)) return 'unknown';
        const elapsed = BigInt(value) - baseline;
        return elapsed >= 0n && elapsed <= 60_000_000_000n ? String(elapsed) : 'unknown';
    };
    const read = (stage) => {
        try {
            return relative(readFileSync(join(directory, stage), 'utf8'));
        } catch {
            return 'unknown';
        }
    };
    const span = (stage) => {
        let markerRename = 'unknown';
        try {
            const raw = JSON.parse(readFileSync(join(directory, stage), 'utf8'));
            const start = relative(raw.start);
            const end = relative(raw.end);
            if (
                start !== 'unknown' &&
                end !== 'unknown' &&
                BigInt(start) <= BigInt(end) &&
                (raw.result === 'return' || raw.result === 'error')
            ) {
                markerRename = { start, end, result: raw.result };
            }
        } catch {
            /* An incomplete record is unknown. */
        }
        return markerRename;
    };
    return {
        parentTimerEntry: read('parent-timer-entry'),
        parentLaunchIntent: read('parent-launch-intent'),
        parentLaunch: span('parent-launch-span'),
        markerRenameIntent: read('marker-rename-intent'),
        markerRename: span('marker-rename-span'),
        traceWriteError: existsSync(join(directory, 'trace-write-error')),
    };
}

module.exports = { mark, markMonotonic, renameWithTrace, launchWithTrace, collectMonotonic };
