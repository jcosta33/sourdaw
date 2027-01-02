import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import {
    levelColor,
    levelTextColor,
    severityIcon,
    BAND_LABELS,
    EvidenceStatus,
    FrequencyBar,
    OverallLevel,
    FrequencyBalance,
    TrackLevelsList,
    IssuesList,
    SuggestionsList,
} from '../MixAnalysisSections';

describe('levelColor — threshold branches', () => {
    it('returns danger for db > -0.5', () => {
        expect(levelColor(0)).toContain('danger');
    });
    it('returns warning for -3 < db <= -0.5', () => {
        expect(levelColor(-1)).toContain('warning');
    });
    it('returns success for db <= -3', () => {
        expect(levelColor(-6)).toContain('success');
    });
});

describe('levelTextColor — threshold branches', () => {
    it('returns danger for db > -0.5', () => {
        expect(levelTextColor(0)).toContain('danger');
    });
    it('returns warning for -3 < db <= -0.5', () => {
        expect(levelTextColor(-2)).toContain('warning');
    });
    it('returns success for db <= -3', () => {
        expect(levelTextColor(-10)).toContain('success');
    });
});

describe('severityIcon — switch branches', () => {
    it('renders an element for critical', () => {
        const result = severityIcon('critical');
        expect(result).toBeTruthy();
    });
    it('renders an element for warning', () => {
        const result = severityIcon('warning');
        expect(result).toBeTruthy();
    });
    it('renders an element for info', () => {
        const result = severityIcon('info');
        expect(result).toBeTruthy();
    });
    it('renders an element for unknown severity (default)', () => {
        const result = severityIcon('unknown' as never);
        expect(result).toBeTruthy();
    });
});

describe('BAND_LABELS — structure', () => {
    it('has 6 bands', () => {
        expect(BAND_LABELS).toHaveLength(6);
    });
    it('includes Sub, Bass, Mid, High with calibrated high bands', () => {
        const labels = BAND_LABELS.map((b) => b.label);
        expect(labels).toContain('Sub');
        expect(labels).toContain('Bass');
        expect(labels).toContain('Mid');
        expect(labels).toContain('High');
        expect(BAND_LABELS.find((b) => b.key === 'highMid')?.range).toBe('2k–8k Hz');
        expect(BAND_LABELS.find((b) => b.key === 'high')?.range).toBe('8k–20k Hz');
    });
});

describe('FrequencyBar — computed text', () => {
    it('renders formatted dB value', () => {
        render(<FrequencyBar label="Sub" range="20–60 Hz" db={-12.5} />);
        expect(screen.getByText('-12.5 dB')).toBeInTheDocument();
    });

    it('renders an unmeasured band as unavailable instead of a number', () => {
        render(<FrequencyBar label="Sub" range="20–60 Hz" db={null} />);
        expect(screen.queryByText(/dB/u)).not.toBeInTheDocument();
        expect(screen.getByText('—')).toBeInTheDocument();
    });
});

describe('EvidenceStatus — measured range and insufficient banner', () => {
    it('renders the stated offline range for measured evidence', () => {
        render(
            <EvidenceStatus
                status={{
                    availability: 'measured',
                    provenance: 'offline-render',
                    range: { startBeat: 0, endBeat: 16, durationSeconds: 8, truncated: false },
                }}
            />
        );
        expect(screen.getByTestId('mix-analysis-range')).toHaveTextContent('Measured offline: beats 0–16 (8.0 s)');
    });

    it('marks truncated offline ranges as capped', () => {
        render(
            <EvidenceStatus
                status={{
                    availability: 'measured',
                    provenance: 'offline-render',
                    range: { startBeat: 0, endBeat: 1200, durationSeconds: 600, truncated: true },
                }}
            />
        );
        expect(screen.getByTestId('mix-analysis-range')).toHaveTextContent(
            'Measured offline: beats 0–1200 (600.0 s) (capped)'
        );
    });

    it('explains every insufficient evidence reason', () => {
        const cases = [
            ['no-clips', null, /No clips in the arrangement/u],
            ['no-signal', { startBeat: 0, endBeat: 16, durationSeconds: 8, truncated: false }, /No signal was rendered/u],
            ['render-busy', { startBeat: 0, endBeat: 16, durationSeconds: 8, truncated: false }, /renderer is busy/u],
            ['render-failed', { startBeat: 0, endBeat: 16, durationSeconds: 8, truncated: false }, /render failed/u],
            ['stale-revision', { startBeat: 0, endBeat: 16, durationSeconds: 8, truncated: false }, /Project changed/u],
        ] as const;

        for (const [reason, range, pattern] of cases) {
            const { unmount } = render(
                <EvidenceStatus status={{ availability: 'insufficient', reason, provenance: 'offline-render', range }} />
            );
            expect(screen.getByTestId('mix-analysis-insufficient')).toHaveTextContent(pattern);
            unmount();
        }
    });
});

describe('OverallLevel — display', () => {
    it('renders true peak, loudness, and RMS values', () => {
        render(<OverallLevel level={{ peakDb: -1.5, rmsDb: -12, loudnessLufs: -14.2 }} />);
        expect(screen.getByText('-1.5 dBTP')).toBeInTheDocument();
        expect(screen.getByText('-14.2 LUFS')).toBeInTheDocument();
        expect(screen.getByText('-12.0 dBFS')).toBeInTheDocument();
    });

    it('renders em dash when integrated loudness is unavailable', () => {
        render(<OverallLevel level={{ peakDb: -75, rmsDb: -80, loudnessLufs: null }} />);
        expect(screen.getByText('—')).toBeInTheDocument();
    });
});

describe('FrequencyBalance — band rendering', () => {
    it('renders all 6 band labels', () => {
        render(<FrequencyBalance bands={{ sub: -20, bass: -15, lowMid: -10, mid: -8, highMid: -12, high: -18 }} />);
        expect(screen.getByText('Sub')).toBeInTheDocument();
        expect(screen.getByText('Bass')).toBeInTheDocument();
        expect(screen.getByText('High')).toBeInTheDocument();
    });
});

describe('TrackLevelsList — track rendering', () => {
    it('shows "No tracks to analyze." when empty', () => {
        render(<TrackLevelsList trackLevels={[]} />);
        expect(screen.getByText('No tracks to analyze.')).toBeInTheDocument();
    });

    it('renders track name and peak dBTP', () => {
        render(
            <TrackLevelsList
                trackLevels={[
                    {
                        trackId: 't1',
                        trackName: 'Kick',
                        peakDb: -3.5,
                        rmsDb: -15,
                        loudnessLufs: -16,
                        isMuted: false,
                        isSoloed: false,
                        isClipping: false,
                    },
                ]}
            />
        );
        expect(screen.getByText('Kick')).toBeInTheDocument();
        expect(screen.getByText('-3.5 dBTP')).toBeInTheDocument();
    });

    it('shows M badge for muted track', () => {
        render(
            <TrackLevelsList
                trackLevels={[
                    {
                        trackId: 't1',
                        trackName: 'Kick',
                        peakDb: -3,
                        rmsDb: -15,
                        loudnessLufs: null,
                        isMuted: true,
                        isSoloed: false,
                        isClipping: false,
                    },
                ]}
            />
        );
        expect(screen.getByText('M')).toBeInTheDocument();
    });

    it('shows S badge for soloed track', () => {
        render(
            <TrackLevelsList
                trackLevels={[
                    {
                        trackId: 't1',
                        trackName: 'Kick',
                        peakDb: -3,
                        rmsDb: -15,
                        loudnessLufs: -16,
                        isMuted: false,
                        isSoloed: true,
                        isClipping: false,
                    },
                ]}
            />
        );
        expect(screen.getByText('S')).toBeInTheDocument();
    });
});

describe('IssuesList — empty vs populated', () => {
    it('returns null for empty issues', () => {
        const { container } = render(<IssuesList issues={[]} />);
        expect(container.firstChild).toBeNull();
    });

    it('renders issue messages', () => {
        render(<IssuesList issues={[{ severity: 'critical', category: 'level', message: 'Master is clipping!' }]} />);
        expect(screen.getByText('Master is clipping!')).toBeInTheDocument();
    });

    it('pluralizes detail for multiple issues', () => {
        render(
            <IssuesList
                issues={[
                    { severity: 'warning', category: 'level', message: 'A' },
                    { severity: 'warning', category: 'level', message: 'B' },
                ]}
            />
        );
        expect(screen.getByText(/2 items need attention/)).toBeInTheDocument();
    });
});

describe('SuggestionsList — empty vs populated', () => {
    it('returns null for empty suggestions', () => {
        const { container } = render(<SuggestionsList suggestions={[]} />);
        expect(container.firstChild).toBeNull();
    });

    it('renders suggestion text', () => {
        render(<SuggestionsList suggestions={['Reduce master gain by 2 dB']} />);
        expect(screen.getByText('Reduce master gain by 2 dB')).toBeInTheDocument();
    });
});
