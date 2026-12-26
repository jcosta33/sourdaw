import { formatTimestamp } from './dsp';

import type { ListenReport } from './analyze';
import type { SecondsWindow } from './beatWindow';
import type { ReportEvent, ScenarioExpectation, SeamWindow } from './scenarioTypes';

type ReportExpectation = Extract<ScenarioExpectation, { kind: 'report' }>;
type SeamReport = ReportExpectation & { aroundSeam: SeamWindow };

/** A listed instant event: when it happened and how far it stood above its local context. */
export type LevelledEvent = { timeSeconds: number; ratioDb: number };

/** Events of the reference export, per event kind, as the CLI measured them. */
export type ReferenceEvents = Partial<Record<ReportEvent, { count: number; events: readonly LevelledEvent[] }>>;

export type ReportCheck = { message: string; timestamps: number[] };

const LABELS: Record<ReportEvent, string> = { clicks: 'click(s)', discontinuities: 'discontinuity(ies)' };

/**
 * The seam's predicted capture time: Play plus whole loop periods. It ignores output latency and
 * seek error, so every position derived from it is approximate.
 */
function predictedSeam(seam: SeamWindow, playStartSeconds: number): number {
    return playStartSeconds + (seam.index * seam.periodBeats * 60) / seam.bpm;
}

function signed(seconds: number): string {
    return `${seconds >= 0 ? '+' : '-'}${Math.abs(seconds).toFixed(3)} s`;
}

/** Export hits within the window's half width of the approximate position; the export starts at the loop start. */
function crossCheck(position: number, seam: SeamWindow, events: ReferenceEvents[ReportEvent]): string {
    if (events === undefined) {
        return 'export not supplied';
    }
    const near = events.events.filter((entry) => Math.abs(entry.timeSeconds - position) <= seam.halfWidthSeconds);
    const truncated = events.count > events.events.length ? ' (export list truncated)' : '';
    const listed = near.length === 0 ? 'none' : near.map((entry) => `${entry.timeSeconds.toFixed(3)} s`).join(', ');
    return `export hits near ${position.toFixed(3)} s: ${listed}${truncated}`;
}

/** Lists the events inside a span of project beats; like a seam report it never passes or fails. */
export function describeBeatReport(
    expectation: ReportExpectation,
    report: ListenReport,
    window: SecondsWindow
): ReportCheck {
    const head = `${expectation.id}: INFORMATIONAL:`;
    if (!window.ok) {
        return { message: `${head} ${window.reason}`, timestamps: [] };
    }
    const metrics = report[expectation.event];
    const inside = metrics.events.filter((entry) => entry.timeSeconds >= window.from && entry.timeSeconds <= window.to);
    const scope = `${formatTimestamp(window.from)}-${formatTimestamp(window.to)} (predicted beat window)`;
    const short = window.to > report.durationSeconds ? '; the window reaches past the captured audio' : '';
    const isTruncated = metrics.count > metrics.events.length;
    const truncated = isTruncated ? '; event list truncated' : '';
    const label = LABELS[expectation.event];
    if (inside.length === 0 && isTruncated) {
        const unproven = 'absence is unproven because the event list is truncated';
        return { message: `${head} no listed events fall within ${scope}${short}; ${unproven}`, timestamps: [] };
    }
    if (inside.length === 0) {
        return { message: `${head} no ${label} within ${scope}${short}`, timestamps: [] };
    }
    const items = inside.map((entry) => `${entry.timeSeconds.toFixed(3)} s (${entry.ratioDb.toFixed(1)} dB)`);
    return {
        message: `${head} ${inside.length} ${label} within ${scope}: ${items.join('; ')}${short}${truncated}`,
        timestamps: inside.map((entry) => entry.timeSeconds),
    };
}

/**
 * Lists a seam window's events for a person to cross-check. It never passes or fails: on dense,
 * non-deterministic material the detector cannot tell a defect from content (see `checkDemoDiscontinuities`).
 */
export function describeReport(
    expectation: SeamReport,
    report: ListenReport,
    playStartSeconds: number | undefined,
    referenceEvents: ReferenceEvents | undefined
): ReportCheck {
    const head = `${expectation.id}: INFORMATIONAL:`;
    if (playStartSeconds === undefined) {
        return { message: `${head} the Play time is unknown, so the seam window cannot be placed`, timestamps: [] };
    }
    const seam = expectation.aroundSeam;
    const centre = predictedSeam(seam, playStartSeconds);
    const from = Math.max(0, centre - seam.halfWidthSeconds);
    const to = centre + seam.halfWidthSeconds;
    const metrics = report[expectation.event];
    const inside = metrics.events.filter((entry) => entry.timeSeconds >= from && entry.timeSeconds <= to);
    const scope = `${formatTimestamp(from)}-${formatTimestamp(to)} (approximate window, predicted seam ${centre.toFixed(3)} s)`;
    const truncated = metrics.count > metrics.events.length ? '; live event list truncated' : '';
    const label = LABELS[expectation.event];
    if (inside.length === 0) {
        return { message: `${head} no ${label} within ${scope}${truncated}`, timestamps: [] };
    }
    const exportEvents = expectation.reference === undefined ? undefined : referenceEvents?.[expectation.event];
    const items = inside.map((entry) => {
        const offset = entry.timeSeconds - centre;
        const check = expectation.reference === undefined ? '' : `; ${crossCheck(offset, seam, exportEvents)}`;
        return `${entry.timeSeconds.toFixed(3)} s (${entry.ratioDb.toFixed(1)} dB, ${signed(offset)} from the predicted seam (approximate)${check})`;
    });
    return {
        message: `${head} ${inside.length} ${label} within ${scope}: ${items.join('; ')}${truncated}`,
        timestamps: inside.map((entry) => entry.timeSeconds),
    };
}
