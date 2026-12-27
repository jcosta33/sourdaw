// @ts-check
// Preloaded by `scripts/runLint.ts` through NODE_OPTIONS, so a lint log shows how close each
// ESLint pass ran to its heap limit. pnpm and ESLint's worker threads load it too and stay silent,
// so with `SOURDAW_LINT_CONCURRENCY` above `off` the heap figure covers the main thread only.
// The heap figure is sampled after major collections and can miss a spike. The resident figure
// is the whole process's peak, so it is the upper bound.
import { constants, PerformanceObserver } from 'node:perf_hooks';
import { getHeapStatistics } from 'node:v8';
import { isMainThread } from 'node:worker_threads';

const ESLINT_BIN = /[\\/]eslint[\\/]bin[\\/]eslint\.js$/;

/** @param {number} bytes */
function toMib(bytes) {
    return Math.round(bytes / 1024 ** 2);
}

/** @param {import('node:perf_hooks').PerformanceEntry} entry */
function isMajorCollection(entry) {
    if (!('detail' in entry) || typeof entry.detail !== 'object' || entry.detail === null) {
        return false;
    }
    return 'kind' in entry.detail && entry.detail.kind === constants.NODE_PERFORMANCE_GC_MAJOR;
}

function reportPeakHeapAtExit() {
    let peakAfterMajorCollection = 0;
    // Entries arrive on a later event loop turn, so each sample is the heap in use shortly after.
    new PerformanceObserver((list) => {
        if (list.getEntries().some(isMajorCollection)) {
            peakAfterMajorCollection = Math.max(peakAfterMajorCollection, process.memoryUsage().heapUsed);
        }
    }).observe({ entryTypes: ['gc'] });

    process.on('exit', () => {
        const peak = peakAfterMajorCollection > 0 ? peakAfterMajorCollection : process.memoryUsage().heapUsed;
        const limit = getHeapStatistics().heap_size_limit;
        // Node reports `maxRSS` in KiB on every platform.
        const resident = process.resourceUsage().maxRSS * 1024;
        process.stdout.write(
            `lint: eslint peak heap ${toMib(peak)} MiB of ${toMib(limit)} MiB (peak resident memory ${toMib(resident)} MiB)\n`
        );
    });
}

if (isMainThread && ESLINT_BIN.test(process.argv[1] ?? '')) {
    reportPeakHeapAtExit();
}
