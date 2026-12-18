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
        for (const result of analysis.results) {
            lines.push(`- ${result.passed ? 'PASS' : 'FAIL'} ${result.message}`);
        }
        lines.push('', `Analysis: \`${analysis.directory}\``, '');
    }
    return lines;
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

function deviceLines(record: RunRecord): string[] {
    const describe = (label: string, devices: RunRecord['devices']['before']) =>
        `- ${label}: ${devices === null ? 'not read' : `output "${devices.output}", input "${devices.input}"`}`;
    return [
        describe('Before', record.devices.before),
        describe('During', record.devices.during),
        describe('After', record.devices.after),
        `- Restore: ${describeRestore(record.deviceRestore)}`,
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

function registryLines(record: RunRecord): string[] {
    if (record.registry === null) {
        return ['- Registry verification did not complete.'];
    }
    const { problems, scopeFiles } = record.registry;
    return [
        problems.length === 0
            ? '- Real application-data locations unchanged.'
            : `- REAL LOCATIONS CHANGED:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`,
        `- Files written under the runtime scope: ${scopeFiles.length}`,
    ];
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
        '## Steps',
        '',
        ...stepLines(record),
        '',
        '## Audio devices',
        '',
        ...deviceLines(record),
        '',
        '## Isolation',
        '',
        ...registryLines(record),
        '',
    ].join('\n');
}
