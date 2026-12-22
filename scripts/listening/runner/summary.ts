import { applicableResults, statusLabel } from '../checkExpectations';
import { informationalLines } from '../renderReport';

import { RESTORE_COMMAND } from './pendingRestore';
import { outputOutcomeOf } from './runRecord';
import { describeTreeStop } from './watchdogTrip';

import type { LocationSummary } from './registryVerification';
import type { RunRecord } from './runRecord';

function verdict(record: RunRecord): string {
    if (record.exitCode === 0) {
        return 'PASS';
    }
    return record.exitCode === 1 ? 'FAIL (expectations)' : 'HARNESS FAILURE';
}

function expectationLines(record: RunRecord): string[] {
    const lines: string[] = [];
    for (const analysis of record.analyses) {
        lines.push(`### Capture \`${analysis.captureId}\``, '');
        if (analysis.error !== null) {
            lines.push(`Analysis failed: ${analysis.error}`, '');
            continue;
        }
        if (analysis.results.length === 0) {
            lines.push('No expectations target this capture.', '');
        }
        for (const result of applicableResults(analysis.results)) {
            lines.push(`- ${statusLabel(result.status)} ${result.message}`);
        }
        const informational = informationalLines(analysis.results);
        if (informational.length > 0) {
            // One level below the capture heading.
            lines.push('', ...informational.map((line) => (line.startsWith('## ') ? `#### ${line.slice(3)}` : line)));
        }
        lines.push('', `Analysis: \`${analysis.directory}\``, '');
    }
    return lines;
}

function notApplicableLines(record: RunRecord): string[] {
    const skipped = record.analyses.flatMap((analysis) =>
        analysis.results
            .filter((result) => result.status === 'not-applicable')
            .map((result) => `- ${statusLabel(result.status)} (capture \`${analysis.captureId}\`) ${result.message}`)
    );
    const all = record.analyses.flatMap((analysis) => analysis.results);
    const lines = ['## Not applicable', ''];
    if (skipped.length === 0) {
        lines.push('None.', '');
        return lines;
    }
    lines.push(...skipped, '');
    if (all.length > 0 && applicableResults(all).length === 0) {
        lines.push('No applicable expectations: every expectation was not applicable, so the run proves nothing.', '');
    }
    return lines;
}

function engineLines(record: RunRecord): string[] {
    const entries = Object.entries(record.engines);
    if (entries.length === 0) {
        return ['- No loopback capture was played.'];
    }
    return entries.map(
        ([id, engine]) =>
            `- \`${id}\`: ${engine.kind} (${engine.samples} samples) ${engine.titles.map((title) => `"${title}"`).join(' | ')}; full titles in run.json`
    );
}

function stepLines(record: RunRecord): string[] {
    return [
        '| # | Step | Duration | Result |',
        '| --- | --- | --- | --- |',
        ...record.steps.map(
            (step) =>
                `| ${step.index} | ${step.description} | ${(step.durationMs / 1000).toFixed(1)} s | ${step.error ?? 'ok'} |`
        ),
    ];
}

function recoveredLines(record: RunRecord): string[] {
    const recovered = record.recoveredRestore;
    if (recovered === null) {
        return [];
    }
    return [
        `- Recovered from a killed run (pid ${recovered.fromRunnerPid}, "${recovered.fromScenario}"): ${recovered.message}`,
    ];
}

/** Why the output is held: a start that recovery or preparation refused, or an app tree not confirmed gone. */
function heldCause(record: RunRecord): string {
    if (record.refusedAtStart) {
        return 'because recovery or preparation refused the start (no app was launched)';
    }
    return "because the app's processes were not confirmed gone";
}

/** The Restore line, worded for the same outcomes the batch headline and the failure text state. */
function restoreLine(record: RunRecord): string {
    const stop = outputOutcomeOf(record);
    const restore = describeRestore(record.deviceRestore);
    if (stop === 'restore-failed') {
        return `- Restore: ${restore}; the output was not restored and the pending-restore record stays: run \`${RESTORE_COMMAND}\` or reset it by hand`;
    }
    if (stop === 'manual-reset') {
        return `- Restore: none; the output already read BlackHole 2ch and no pending-restore record says what to restore. Set the real output by hand once no app process of an earlier run is alive, then run again (\`${RESTORE_COMMAND}\` has nothing to restore)`;
    }
    if (stop === 'held') {
        return `- Restore: HELD on BlackHole, ${heldCause(record)} (${restore}); once no app process is alive, run \`${RESTORE_COMMAND}\` or reset the output by hand`;
    }
    if (stop === 'not-confirmed-held') {
        const why = record.refusedAtStart ? 'the start was refused and ' : '';
        return `- Restore: ${why}the output is not confirmed held on BlackHole 2ch (${restore}), so it may be audible: mute it; once no app process is alive, run \`${RESTORE_COMMAND}\` or reset it by hand`;
    }
    return `- Restore: ${restore}`;
}

function deviceLines(record: RunRecord): string[] {
    const describe = (label: string, devices: RunRecord['devices']['before']) =>
        `- ${label}: ${devices === null ? 'not read' : `output "${devices.output}", input "${devices.input}"`}`;
    return [
        ...recoveredLines(record),
        describe('Before', record.devices.before),
        describe('During', record.devices.during),
        describe('After', record.devices.after),
        restoreLine(record),
        `- App processes: ${record.appTree === null ? 'no stop recorded' : describeTreeStop(record.appTree)}`,
    ];
}

function describeRestore(restore: RunRecord['deviceRestore']): string {
    if (restore === null) {
        return 'not attempted';
    }
    if (restore.ok) {
        return `ok (read back "${String(restore.readBack)}")`;
    }
    return `FAILED (${restore.error ?? String(restore.readBack)})`;
}

function watchdogLines(record: RunRecord): string[] {
    const trip = record.watchdog;
    if (trip === null) {
        return ['- Not tripped: the default output stayed on the capture device while audio played.'];
    }
    return [
        `- TRIPPED at ${trip.trippedAt}: the default output became "${trip.observedOutput}", expected "${trip.expectedOutput}".`,
        `- App: ${describeTreeStop(trip.tree)}.`,
        `- Output ${trip.outputHeld ? 'HELD on BlackHole' : 'restore'}: ${describeRestore(trip.restore)}.`,
        `- Input read back: ${trip.inputReadBack === null ? `unreadable (${trip.inputError ?? 'unknown'})` : `"${trip.inputReadBack}"`}.`,
    ];
}

function describeLocation(location: LocationSummary | undefined): string {
    if (location === undefined) {
        return 'not read';
    }
    if (!location.exists) {
        return 'absent';
    }
    return `${location.entryCount} entries`;
}

function registryLines(record: RunRecord): string[] {
    if (record.registry === null) {
        return ['- Registry verification did not complete.'];
    }
    const { problems, problemCount, error, scopeFiles, before, after } = record.registry;
    const lines: string[] = [];
    if (error !== null) {
        lines.push(`- REAL LOCATIONS NOT PROVED UNCHANGED: ${error}`);
    } else if (problemCount === 0) {
        lines.push('- Real application locations unchanged (recursive, stat-only, read-only).');
    } else {
        lines.push(
            `- REAL LOCATIONS CHANGED (${problemCount}, first ${problems.length} listed):`,
            ...problems.map((problem) => `  - ${problem}`)
        );
    }
    for (const [index, location] of before.entries()) {
        lines.push(`  - ${location.path}: ${describeLocation(location)}, after ${describeLocation(after[index])}`);
    }
    lines.push(`- Files written under the runtime scope: ${scopeFiles.length}`);
    return lines;
}

export function renderSummary(record: RunRecord): string {
    return [
        `# Listening run: ${record.scenarioId}`,
        '',
        `Result: **${verdict(record)}**${record.failure === null ? '' : ` - ${record.failure}`}`,
        '',
        `- Lane HEAD: \`${record.laneHead}\``,
        `- Started ${record.startedAt}, finished ${record.finishedAt ?? 'not finished'}`,
        `- Captures: ${record.captures.map((capture) => `${capture.id} (${capture.sha256.slice(0, 12)})`).join(', ') || 'none'}`,
        '',
        '## Expectations',
        '',
        ...expectationLines(record),
        ...notApplicableLines(record),
        '## Engine while playing',
        '',
        ...engineLines(record),
        '',
        '## Steps',
        '',
        ...stepLines(record),
        '',
        '## Audio devices',
        '',
        ...deviceLines(record),
        '',
        '## Output watchdog',
        '',
        ...watchdogLines(record),
        '',
        '## Isolation',
        '',
        ...registryLines(record),
        '',
    ].join('\n');
}
