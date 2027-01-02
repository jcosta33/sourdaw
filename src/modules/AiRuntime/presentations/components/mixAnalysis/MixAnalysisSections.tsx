import { type ReactElement } from 'react';

import { AlertCircle, AlertTriangle, Info, Volume2 } from 'lucide-react';

import { DawMicroBadge } from '#/components/daw/DawMicroBadge';
import { DawReadoutRow } from '#/components/daw/DawReadoutRow';
import { DawStatusDot } from '#/components/daw/DawStatusDot';
import { DawUtilityListRow } from '#/components/daw/DawUtilityListRow';
import { DawUtilityMetric } from '#/components/daw/DawUtilityMetric';
import { DawUtilitySection } from '#/components/daw/DawUtilitySection';
import { Row, Stack } from '#/components/layout';

import { type MixAnalysis, type MixIssue } from '../../../models/MixAnalysis';

// ── Shared helpers ──────────────────────────────────────────────────────

export const levelColor = (db: number): string => {
    if (db > -0.5) {
        return 'bg-[var(--color-state-danger)]';
    }
    if (db > -3) {
        return 'bg-[var(--color-state-warning)]';
    }
    if (db > -12) {
        return 'bg-[var(--color-state-success)]';
    }
    return 'bg-[var(--color-state-success)]';
};

export const levelTextColor = (db: number): string => {
    if (db > -0.5) {
        return 'text-[var(--color-state-danger)]';
    }
    if (db > -3) {
        return 'text-[var(--color-state-warning)]';
    }
    return 'text-[var(--color-state-success)]';
};

export const severityIcon = (severity: MixIssue['severity']): ReactElement => {
    switch (severity) {
        case 'critical':
            return <AlertCircle className="size-3 shrink-0 text-[var(--color-state-danger)]" />;
        case 'warning':
            return <AlertTriangle className="size-3 shrink-0 text-[var(--color-state-warning)]" />;
        case 'info':
            return <Info className="size-3 shrink-0 text-[var(--color-accent-cyan)]" />;
        default:
            return <Info className="size-3 shrink-0 text-[var(--color-accent-cyan)]" />;
    }
};

export const BAND_LABELS: Array<{ key: keyof MixAnalysis['frequencyBalance']; label: string; range: string }> = [
    { key: 'sub', label: 'Sub', range: '20–60 Hz' },
    { key: 'bass', label: 'Bass', range: '60–250 Hz' },
    { key: 'lowMid', label: 'Low-Mid', range: '250–500 Hz' },
    { key: 'mid', label: 'Mid', range: '500–2k Hz' },
    { key: 'highMid', label: 'Hi-Mid', range: '2k–8k Hz' },
    { key: 'high', label: 'High', range: '8k–20k Hz' },
];

// ── FrequencyBar ────────────────────────────────────────────────────────

type FrequencyBarProps = { label: string; range: string; db: number | null };

export const FrequencyBar = ({ label, range, db }: FrequencyBarProps): ReactElement => {
    // `null` means the analyser could not resolve this band; it renders as an
    // unavailable readout instead of a number that was never measured.
    if (db === null) {
        return (
            <DawUtilityMetric
                label={<span title={range}>{label}</span>}
                value="—"
                meterValue={0}
                meterFillClassName="bg-[var(--color-muted)]"
            />
        );
    }
    const normalizedWidth = Math.max(0, Math.min(100, ((db + 100) / 100) * 100));
    return (
        <DawUtilityMetric
            label={<span title={range}>{label}</span>}
            value={`${db.toFixed(1)} dB`}
            meterValue={normalizedWidth}
            meterFillClassName={levelColor(db)}
        />
    );
};

// ── EvidenceStatus ──────────────────────────────────────────────────────

type InsufficientReason = Extract<MixAnalysis['status'], { availability: 'insufficient' }>['reason'];

const INSUFFICIENT_STATUS_MESSAGES: Record<InsufficientReason, string> = {
    'no-clips': 'No clips in the arrangement — add audio or MIDI clips before analyzing.',
    'no-signal': 'No signal was rendered over the measured range — check mutes or clip levels.',
    'render-busy': 'Offline renderer is busy — wait for the active render to finish and refresh.',
    'render-failed': 'Offline mix render failed — check track routing and refresh.',
    'stale-revision': 'Project changed during measurement — refresh to measure the current mix.',
};

function formatBeat(beat: number): string {
    return Number.isInteger(beat) ? String(beat) : beat.toFixed(1);
}

type EvidenceStatusProps = { status: MixAnalysis['status'] };

export const EvidenceStatus = ({ status }: EvidenceStatusProps): ReactElement => {
    if (status.availability === 'measured') {
        const { range } = status;
        return (
            <div
                role="status"
                data-testid="mix-analysis-range"
                className="rounded bg-surface-overlay px-2 py-1.5 text-[10px] text-muted-foreground"
            >
                Measured offline: beats {formatBeat(range.startBeat)}–{formatBeat(range.endBeat)} (
                {range.durationSeconds.toFixed(1)} s){range.truncated ? ' (capped)' : ''}
            </div>
        );
    }

    return (
        <div
            role="status"
            data-testid="mix-analysis-insufficient"
            className="rounded bg-surface-overlay px-2 py-1.5 text-[10px] text-[var(--color-state-warning)]"
        >
            {INSUFFICIENT_STATUS_MESSAGES[status.reason]}
        </div>
    );
};

// ── OverallLevel ────────────────────────────────────────────────────────

type OverallLevelProps = { level: MixAnalysis['overallLevel'] };

export const OverallLevel = ({ level }: OverallLevelProps): ReactElement => (
    <DawUtilitySection title="Master Level" detail="Offline loudness, true peak, and RMS over the measured range.">
        <DawUtilityMetric
            label="True Peak"
            value={`${level.peakDb.toFixed(1)} dBTP`}
            startSlot={<DawStatusDot className={`mt-0.5 size-2.5 ${levelColor(level.peakDb)}`} />}
            valueClassName={`text-xs font-medium ${levelTextColor(level.peakDb)}`}
        >
            <DawReadoutRow
                label="Loudness"
                value={level.loudnessLufs !== null ? `${level.loudnessLufs.toFixed(1)} LUFS` : '—'}
                valueClassName="text-xs"
            />
            <DawReadoutRow label="RMS" value={`${level.rmsDb.toFixed(1)} dBFS`} valueClassName="text-xs" />
        </DawUtilityMetric>
    </DawUtilitySection>
);

// ── FrequencyBalance ────────────────────────────────────────────────────

type FrequencyBalanceProps = { bands: MixAnalysis['frequencyBalance'] };

export const FrequencyBalance = ({ bands }: FrequencyBalanceProps): ReactElement => (
    <DawUtilitySection title="Frequency Balance" detail="Pink-noise-calibrated energy per octave by band.">
        <Stack gap={1.5}>
            {BAND_LABELS.map(({ key, label, range }) => (
                <FrequencyBar key={key} label={label} range={range} db={bands[key]} />
            ))}
        </Stack>
    </DawUtilitySection>
);

// ── TrackLevelsList ─────────────────────────────────────────────────────

type TrackLevelsListProps = { trackLevels: MixAnalysis['trackLevels'] };

export const TrackLevelsList = ({ trackLevels }: TrackLevelsListProps): ReactElement => (
    <DawUtilitySection
        title="Track Levels"
        detail={`${trackLevels.length} track${trackLevels.length === 1 ? '' : 's'} in the current scan.`}
    >
        {trackLevels.length > 0 ? (
            <Stack gap={1}>
                {trackLevels.map((tl) => (
                    <DawUtilityListRow
                        key={tl.trackId}
                        dimmed={tl.isMuted}
                        className="rounded bg-surface-overlay/70 px-2"
                        startSlot={<Volume2 className="size-3 text-muted-foreground" />}
                        title={tl.trackName}
                        endSlot={
                            <Row gap={2}>
                                {tl.isMuted ? (
                                    <DawMicroBadge className="px-1" tone="muted">
                                        M
                                    </DawMicroBadge>
                                ) : null}
                                {tl.isSoloed ? (
                                    <DawMicroBadge className="px-1" tone="peach">
                                        S
                                    </DawMicroBadge>
                                ) : null}
                                <span
                                    className={`text-[10px] font-mono ${tl.isClipping ? 'underline text-[var(--color-state-danger)]' : 'text-muted-foreground'}`}
                                >
                                    {tl.peakDb.toFixed(1)} dBTP
                                </span>
                                <DawStatusDot className={levelColor(tl.peakDb)} />
                            </Row>
                        }
                    />
                ))}
            </Stack>
        ) : (
            <p className="text-[10px] text-muted-foreground">No tracks to analyze.</p>
        )}
    </DawUtilitySection>
);

// ── IssuesList ──────────────────────────────────────────────────────────

type IssuesListProps = { issues: MixIssue[] };

export const IssuesList = ({ issues }: IssuesListProps): ReactElement | null => {
    if (issues.length === 0) {
        return null;
    }
    return (
        <DawUtilitySection
            title="Issues"
            detail={`${issues.length} item${issues.length === 1 ? '' : 's'} need attention.`}
        >
            <Stack gap={1}>
                {issues.map((issue, index) => (
                    <Row align="start" gap={1.5} className="rounded bg-surface-overlay px-2 py-1.5" key={index}>
                        {severityIcon(issue.severity)}
                        <span className="text-[10px] text-foreground leading-tight">{issue.message}</span>
                    </Row>
                ))}
            </Stack>
        </DawUtilitySection>
    );
};

// ── SuggestionsList ─────────────────────────────────────────────────────

type SuggestionsListProps = { suggestions: string[] };

export const SuggestionsList = ({ suggestions }: SuggestionsListProps): ReactElement | null => {
    if (suggestions.length === 0) {
        return null;
    }
    return (
        <DawUtilitySection title="Suggestions" detail="Quick next moves suggested by the current analysis.">
            <Stack as="ul" gap={1}>
                {suggestions.map((state, index) => (
                    <Row
                        as="li"
                        align="start"
                        gap={1.5}
                        className="text-[10px] text-muted-foreground leading-tight"
                        key={index}
                    >
                        <span className="shrink-0 mt-0.5">•</span>
                        <span>{state}</span>
                    </Row>
                ))}
            </Stack>
        </DawUtilitySection>
    );
};
