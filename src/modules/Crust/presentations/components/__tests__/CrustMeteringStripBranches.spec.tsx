import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { CrustMeteringStrip } from '../CrustMeteringStrip';

function defaultProps(overrides: Record<string, unknown> = {}) {
    return {
        grDb: -3,
        outputDb: -6,
        lufsIntegrated: -14,
        lufsShortTerm: -14,
        lufsMomentary: -14,
        lra: 5.5,
        truepeakMax: -1.0,
        truepeakExceeded: false,
        lufsTarget: null,
        onResetTp: vi.fn(),
        ...overrides,
    };
}

beforeEach(() => {
    vi.clearAllMocks();
});

describe('CrustMeteringStrip — integrated LUFS display', () => {
    it('shows formatted LUFS value', () => {
        render(<CrustMeteringStrip {...defaultProps({ lufsIntegrated: -14 })} />);
        // Multiple readouts may show -14.0 (integrated, ST, MOM)
        expect(screen.getAllByText('-14.0').length).toBeGreaterThan(0);
    });

    it('shows em dash when LUFS is -99 or lower', () => {
        render(<CrustMeteringStrip {...defaultProps({ lufsIntegrated: -99 })} />);
        // The -99 value shows '—'
        expect(screen.getByLabelText('Integrated LUFS: no data')).toHaveTextContent('—');
    });

    it('aria-label includes formatted integrated LUFS', () => {
        render(<CrustMeteringStrip {...defaultProps({ lufsIntegrated: -12 })} />);
        expect(screen.getByLabelText(/Integrated LUFS: -12\.0/)).toBeInTheDocument();
    });
});

describe('CrustMeteringStrip — target diff', () => {
    it('does not show target diff when lufsTarget is null', () => {
        render(<CrustMeteringStrip {...defaultProps({ lufsTarget: null })} />);
        // No parenthesized diff text
        expect(screen.queryByText(/^\(/)).toBeNull();
    });

    it('shows positive target diff with + sign when integrated > target', () => {
        render(<CrustMeteringStrip {...defaultProps({ lufsIntegrated: -12, lufsTarget: -14 })} />);
        expect(screen.getByText('(+2.0)')).toBeInTheDocument();
    });

    it('shows negative target diff without + sign when integrated < target', () => {
        render(<CrustMeteringStrip {...defaultProps({ lufsIntegrated: -16, lufsTarget: -14 })} />);
        expect(screen.getByText('(-2.0)')).toBeInTheDocument();
    });
});

describe('CrustMeteringStrip — true peak LED', () => {
    it('shows "Clear" when truepeakExceeded is false', () => {
        render(<CrustMeteringStrip {...defaultProps({ truepeakExceeded: false })} />);
        expect(screen.getByText('Clear')).toBeInTheDocument();
    });

    it('shows ceiling exceeded when truepeakExceeded is true', () => {
        render(<CrustMeteringStrip {...defaultProps({ truepeakExceeded: true })} />);
        expect(screen.getByText('Ceiling exceeded')).toBeInTheDocument();
    });

    it('reset button calls onResetTp when clicked', () => {
        const onResetTp = vi.fn();
        render(<CrustMeteringStrip {...defaultProps({ onResetTp })} />);
        fireEvent.click(screen.getByRole('button', { name: /reset peak/i }));
        expect(onResetTp).toHaveBeenCalledTimes(1);
    });

    it('provides a visible 24 pixel reset target', () => {
        render(<CrustMeteringStrip {...defaultProps()} />);

        const reset = screen.getByRole('button', { name: 'Reset peak' });
        expect(reset).toHaveClass('min-h-6');
        expect(reset).toHaveTextContent('Reset peak');
    });
});

describe('CrustMeteringStrip — LRA display', () => {
    it('shows LRA with LU unit', () => {
        render(<CrustMeteringStrip {...defaultProps({ lra: 7.3 })} />);
        expect(screen.getByText('7.3 LU')).toBeInTheDocument();
    });

    it('aria-label includes formatted LRA', () => {
        render(<CrustMeteringStrip {...defaultProps({ lra: 7.3 })} />);
        expect(screen.getByLabelText(/Loudness range: 7\.3 LU/)).toBeInTheDocument();
    });
});

describe('CrustMeteringStrip — GR display', () => {
    it('GR aria-label includes absolute gain reduction', () => {
        render(<CrustMeteringStrip {...defaultProps({ grDb: -4.5 })} />);
        expect(screen.getByRole('meter', { name: 'Gain reduction' })).toHaveAttribute('aria-valuetext', '4.5 dB');
    });
});

describe('CrustMeteringStrip — semantic meter text', () => {
    it('uses theme-aware roles for neutral status and meter labels', () => {
        render(<CrustMeteringStrip {...defaultProps({ grDb: 0 })} />);
        expect(screen.getByText('Clear')).toHaveClass('bg-surface-default', 'text-text-secondary');
        expect(screen.getByText('Peak')).toHaveClass('text-muted-foreground');
        expect(screen.getByText('GR')).toHaveClass('text-muted-foreground');
        expect(screen.getByText('0.0 dB').style.color).toBe('var(--color-text-primary)');
    });
});

describe('CrustMeteringStrip — section headers', () => {
    it('renders processed output, Loudness, and TP max sections', () => {
        render(<CrustMeteringStrip {...defaultProps()} />);
        expect(screen.getByText('Processed output')).toBeInTheDocument();
        expect(screen.getByText('Loudness')).toBeInTheDocument();
        expect(screen.getByText('TP max')).toBeInTheDocument();
    });
});

describe('CrustMeteringStrip — semantic loudness colors', () => {
    it.each([
        { lufsIntegrated: -14, lufsTarget: null, color: 'var(--color-text-primary)' },
        { lufsIntegrated: -14, lufsTarget: -14, color: 'var(--color-state-play)' },
        { lufsIntegrated: -12, lufsTarget: -14, color: 'var(--color-state-danger)' },
        { lufsIntegrated: -16, lufsTarget: -14, color: 'var(--color-text-primary)' },
    ])('uses $color for integrated $lufsIntegrated against target $lufsTarget', (props) => {
        render(<CrustMeteringStrip {...defaultProps(props)} />);

        const integrated = screen.getByLabelText(`Integrated LUFS: ${props.lufsIntegrated.toFixed(1)}`);
        expect(integrated.style.color).toBe(props.color);
        expect(screen.getByText('LUFS')).toHaveClass('text-muted-foreground');
        expect(screen.getByText('LUFS')).not.toHaveClass('text-muted-foreground/50');
    });

    it.each([
        { lufsIntegrated: -14, lufsTarget: -14, text: '(0.0)', color: 'var(--color-state-play)' },
        { lufsIntegrated: -12, lufsTarget: -14, text: '(+2.0)', color: 'var(--color-state-danger)' },
        { lufsIntegrated: -16, lufsTarget: -14, text: '(-2.0)', color: 'var(--color-state-warning)' },
    ])('uses $color for target delta $text', (props) => {
        render(<CrustMeteringStrip {...defaultProps(props)} />);

        expect(screen.getByText(props.text).style.color).toBe(props.color);
    });
});

describe('truthful processed metering', () => {
    it('exposes one processed peak and an independent gain reduction in their actual units', () => {
        render(<CrustMeteringStrip {...defaultProps({ outputDb: -6, grDb: -4.5 })} />);
        const peak = screen.getByRole('meter', { name: 'Processed peak' });
        expect(peak).toHaveAttribute('aria-valuemin', '-60');
        expect(peak).toHaveAttribute('aria-valuemax', '6');
        expect(peak).toHaveAttribute('aria-valuenow', '-6');
        expect(peak).toHaveAttribute('aria-valuetext', '-6.0 dBFS');
        const reduction = screen.getByRole('meter', { name: 'Gain reduction' });
        expect(reduction).toHaveAttribute('aria-valuemin', '0');
        expect(reduction).toHaveAttribute('aria-valuemax', '18');
        expect(reduction).toHaveAttribute('aria-valuenow', '4.5');
        expect(reduction).toHaveAttribute('aria-valuetext', '4.5 dB');
        expect(screen.getAllByRole('meter')).toHaveLength(2);
    });

    it('shows missing loudness and held peak without a target delta', () => {
        render(<CrustMeteringStrip {...defaultProps({ lufsIntegrated: -100, lufsTarget: -14, truepeakMax: -100 })} />);
        expect(screen.getByLabelText('Integrated LUFS: no data')).toHaveTextContent('—');
        expect(screen.getByLabelText('Held true peak: no data')).toHaveTextContent('—');
        expect(screen.queryByText(/^\(/)).toBeNull();
    });
});

describe('meter floors and held peak', () => {
    it('exposes the output floor and zero gain reduction', () => {
        render(<CrustMeteringStrip {...defaultProps({ outputDb: -100, grDb: 0 })} />);
        expect(screen.getByRole('meter', { name: 'Processed peak' })).toHaveAttribute(
            'aria-valuetext',
            'Below meter floor'
        );
        expect(screen.getByRole('meter', { name: 'Gain reduction' })).toHaveAttribute('aria-valuenow', '0');
    });
    it('clamps meter range while retaining the actual reduction and held peak', () => {
        render(<CrustMeteringStrip {...defaultProps({ grDb: -24, truepeakMax: -0.7 })} />);
        expect(screen.getByRole('meter', { name: 'Gain reduction' })).toHaveAttribute('aria-valuenow', '18');
        expect(screen.getByRole('meter', { name: 'Gain reduction' })).toHaveAttribute('aria-valuetext', '24.0 dB');
        expect(screen.getByLabelText('Held true peak: -0.7 dBTP')).toHaveTextContent('-0.7 dBTP');
    });
});

describe('processed peak severity', () => {
    it.each([
        { outputDb: -20, color: 'var(--color-state-play)' },
        { outputDb: -10, color: 'var(--color-state-warning)' },
        { outputDb: 0, color: 'var(--color-state-danger)' },
    ])('uses the expected color at $outputDb dBFS', ({ outputDb, color }) => {
        render(<CrustMeteringStrip {...defaultProps({ outputDb })} />);
        const fill = screen.getByRole('meter', { name: 'Processed peak' }).firstElementChild;
        if (!(fill instanceof HTMLElement)) {
            throw new TypeError('Processed peak fill is missing');
        }
        expect(fill.style.backgroundColor).toBe(color);
    });
});

describe('processed peak scale', () => {
    it.each([
        { value: -80, clamped: '-60', text: '-80.0 dBFS' },
        { value: 8, clamped: '6', text: '8.0 dBFS' },
    ])('clamps $value but retains its actual reading', ({ value, clamped, text }) => {
        render(<CrustMeteringStrip {...defaultProps({ outputDb: value })} />);
        const meter = screen.getByRole('meter', { name: 'Processed peak' });
        expect(meter).toHaveAttribute('aria-valuenow', clamped);
        expect(meter).toHaveAttribute('aria-valuetext', text);
    });
});

describe('short-term and momentary loudness', () => {
    it('shows no data at the floor', () => {
        render(<CrustMeteringStrip {...defaultProps({ lufsShortTerm: -99, lufsMomentary: -100 })} />);
        expect(screen.getByLabelText('Short-term LUFS: no data')).toHaveTextContent('—');
        expect(screen.getByLabelText('Momentary LUFS: no data')).toHaveTextContent('—');
    });
    it('shows numeric values and their accessible labels', () => {
        render(<CrustMeteringStrip {...defaultProps({ lufsShortTerm: -12.3, lufsMomentary: -8.7 })} />);
        expect(screen.getByLabelText('Short-term LUFS: -12.3')).toHaveTextContent('-12.3');
        expect(screen.getByLabelText('Momentary LUFS: -8.7')).toHaveTextContent('-8.7');
    });
});

it('shows no loudness data or target delta for NaN readings', () => {
    render(
        <CrustMeteringStrip
            {...defaultProps({
                lufsIntegrated: Number.NaN,
                lufsShortTerm: Number.NaN,
                lufsMomentary: Number.NaN,
                lufsTarget: -14,
            })}
        />
    );
    expect(screen.getByLabelText('Integrated LUFS: no data')).toHaveTextContent('—');
    expect(screen.getByLabelText('Short-term LUFS: no data')).toHaveTextContent('—');
    expect(screen.getByLabelText('Momentary LUFS: no data')).toHaveTextContent('—');
    expect(screen.queryByText(/^\(/)).toBeNull();
});
