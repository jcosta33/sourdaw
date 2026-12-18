import { formatTimestamp } from './dsp';

import type { ListenReport } from './analyze';
import type { ExpectationResult } from './checkExpectations';

const MAX_LINES_PER_LIST = 50;

function fixed(value: number | null, digits: number, unit: string): string {
    return value === null ? 'n/a' : `${value.toFixed(digits)} ${unit}`.trim();
}

function headlineRows(report: ListenReport): [string, string][] {
    return [
        ['Duration', `${report.durationSeconds.toFixed(3)} s`],
        ['Sample rate / channels', `${report.sampleRate} Hz / ${report.channels}`],
        ['Integrated loudness', fixed(report.integratedLufs, 1, 'LUFS')],
        ['Short-term max (3 s)', fixed(report.shortTermMaxLufs, 1, 'LUFS')],
        ['Momentary max (0.4 s)', fixed(report.momentaryMaxLufs, 1, 'LUFS')],
        ['True peak', fixed(report.truePeakDbtp, 2, 'dBTP')],
        ['Sample peak', fixed(report.samplePeakDbfs, 2, 'dBFS')],
        ['DC offset (worst channel)', fixed(report.dcOffsetDbfs, 1, 'dBFS')],
        ['Noise floor', fixed(report.noiseFloorDbfs, 1, 'dBFS')],
        ['Tail', fixed(report.tailSeconds, 2, 's')],
        ['End level', fixed(report.endLevelDbfs, 1, 'dBFS')],
        ['Stereo correlation', report.stereo === null ? 'n/a (mono)' : fixed(report.stereo.correlation, 3, '')],
        [
            'Min 400 ms correlation',
            report.stereo === null ? 'n/a (mono)' : fixed(report.stereo.minWindowCorrelation, 3, ''),
        ],
        ['Onsets', String(report.onsets.count)],
    ];
}

function list(title: string, total: number, lines: string[]): string[] {
    if (total === 0) {
        return [`### ${title}`, '', 'None.', ''];
    }
    const shown = lines.slice(0, MAX_LINES_PER_LIST).map((line) => `- ${line}`);
    const more = total > shown.length ? [`- ... ${total - shown.length} more (see report.json)`] : [];
    return [`### ${title} (${total})`, '', ...shown, ...more, ''];
}

function eventLists(report: ListenReport): string[] {
    return [
        ...list(
            'Clicks',
            report.clicks.count,
            report.clicks.events.map(
                (e) =>
                    `${formatTimestamp(e.timeSeconds)} ch${e.channel} ${e.magnitudeDb.toFixed(1)} dB (${e.ratioDb.toFixed(1)} dB over context)`
            )
        ),
        ...list(
            'Discontinuities',
            report.discontinuities.count,
            report.discontinuities.events.map(
                (e) => `${formatTimestamp(e.timeSeconds)} ch${e.channel} step ${e.step.toFixed(3)}`
            )
        ),
        ...list(
            'Silence gaps',
            report.silenceGaps.count,
            report.silenceGaps.events.map(
                (e) => `${formatTimestamp(e.startSeconds)} for ${(e.durationSeconds * 1000).toFixed(1)} ms`
            )
        ),
        ...list(
            'Clipping',
            report.clipping.count,
            report.clipping.events.map((e) => `${formatTimestamp(e.timeSeconds)} ch${e.channel} ${e.samples} samples`)
        ),
    ];
}

function comparisonLines(report: ListenReport): string[] {
    const comparison = report.comparison;
    if (comparison === null) {
        return [];
    }
    const worst =
        comparison.worstWindow === null
            ? 'none'
            : `${formatTimestamp(comparison.worstWindow.startSeconds)} at ${comparison.worstWindow.residualDb.toFixed(2)} dB`;
    return [
        '## Reference comparison',
        '',
        '| Metric | Value |',
        '| --- | --- |',
        `| Reference | ${comparison.referencePath} |`,
        `| Reference downmix | ${comparison.referenceDownmix ?? 'none'} |`,
        `| Lag | ${comparison.lagSamples} samples (${(comparison.lagSeconds * 1000).toFixed(3)} ms) |`,
        `| Correlation | ${comparison.correlation.toFixed(5)} |`,
        `| Null residual | ${comparison.nullResidualDb.toFixed(2)} dB |`,
        `| Gain-matched residual | ${comparison.gainMatchedResidualDb.toFixed(2)} dB (gain ${fixed(comparison.gainDb, 3, 'dB')}) |`,
        `| Worst 100 ms window | ${worst} |`,
        '',
    ];
}

function expectationLines(results: readonly ExpectationResult[]): string[] {
    if (results.length === 0) {
        return [];
    }
    return [
        '## Expectations',
        '',
        ...results.map((result) => `- ${result.passed ? 'PASS' : 'FAIL'} ${result.message}`),
        '',
    ];
}

export function renderMarkdown(report: ListenReport, results: readonly ExpectationResult[]): string {
    const lines = [
        `# Listening report${report.title === null ? '' : `: ${report.title}`}`,
        '',
        `Input: \`${report.inputPath}\` (sha256 \`${report.inputSha256}\`)`,
        '',
        '| Metric | Value |',
        '| --- | --- |',
        ...headlineRows(report).map(([name, value]) => `| ${name} | ${value} |`),
        '',
        '## Events',
        '',
        ...eventLists(report),
        ...comparisonLines(report),
        ...expectationLines(results),
    ];
    return `${lines.join('\n')}\n`;
}
