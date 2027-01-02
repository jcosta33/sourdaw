import type { LoopbackDriftMeasurement, LoopbackPassMeasurement } from './loopbackMeasure';

function formatSamplesAndMs(samples: number, ms: number, signed: boolean): string {
    const signSmp = signed && samples > 0 ? '+' : '';
    const signMs = signed && ms > 0 ? '+' : '';
    return `${signSmp}${samples} smp / ${signMs}${ms.toFixed(2)} ms`;
}

function formatDriftCell(drift: LoopbackDriftMeasurement | null, isFinalRow: boolean): string {
    if (!drift || !isFinalRow) {
        return '-';
    }
    const signMs = drift.driftMs > 0 ? '+' : '';
    const signPpm = drift.driftPpm > 0 ? '+' : '';
    return `${signMs}${drift.driftMs.toFixed(2)} ms (${signPpm}${drift.driftPpm.toFixed(1)} ppm)`;
}

function padRow(cells: readonly string[], widths: readonly number[]): string {
    return cells.map((cell, index) => cell.padEnd(widths[index] ?? cell.length)).join(' | ');
}

/**
 * Formats one aligned plain-text summary table covering all loopback measurement
 * passes, optional drift over the session, and the overall PASS/FAIL verdict.
 */
export function formatLoopbackSummaryTable(
    passes: readonly LoopbackPassMeasurement[],
    drift: LoopbackDriftMeasurement | null = null
): string {
    const headers = ['Pass', 'Rate', 'Reported', 'Measured', 'Offset', 'Drift', 'Corr', 'Limit', 'Status'];
    const rows = passes.map((pass, index) => {
        const isLast = index === passes.length - 1;
        const limitText = `±${pass.maxOffsetMs.toFixed(2)} ms`;
        const rowPass = pass.pass && (!isLast || drift === null || drift.pass);
        return [
            pass.label,
            `${pass.sampleRate} Hz`,
            formatSamplesAndMs(pass.reportedLatencySamples, pass.reportedLatencyMs, false),
            formatSamplesAndMs(pass.measuredLagSamples, pass.measuredLagMs, true),
            formatSamplesAndMs(pass.offsetSamples, pass.offsetMs, true),
            formatDriftCell(drift, isLast),
            pass.correlation.toFixed(4),
            limitText,
            rowPass ? 'PASS' : 'FAIL',
        ];
    });

    const widths = headers.map((header, columnIndex) =>
        Math.max(header.length, ...rows.map((row) => (row[columnIndex] ?? '').length))
    );
    const separator = widths.map((width) => '-'.repeat(width)).join('-+-');
    const lines = [padRow(headers, widths), separator, ...rows.map((row) => padRow(row, widths))];

    const failures = passes
        .filter((pass) => !pass.pass)
        .map((pass) => `${pass.label}: ${pass.failureReason ?? 'failed'}`);
    if (drift && !drift.pass && drift.failureReason) {
        failures.push(`drift: ${drift.failureReason}`);
    }

    const verdict =
        failures.length === 0 ? 'OVERALL: PASS' : `OVERALL: FAIL - ${failures.join('; ')}`;
    return `${lines.join('\n')}\n${verdict}`;
}
