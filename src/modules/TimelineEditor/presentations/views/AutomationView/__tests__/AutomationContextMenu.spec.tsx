import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { AutomationContextMenu } from '../AutomationContextMenu';

vi.mock('#/utils/Styles/cn', () => ({
    cn: (...inputs: unknown[]) => inputs.filter(Boolean).join(' '),
}));

const firstEnabledMenuEntry = (menu: HTMLElement): HTMLElement => {
    const entries = Array.from(
        menu.querySelectorAll<HTMLElement>(
            'button, a[href], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]'
        )
    );
    const entry = entries.find(
        (candidate) => !candidate.hasAttribute('disabled') && candidate.getAttribute('aria-disabled') !== 'true'
    );
    if (!entry) {
        throw new Error('Expected the menu to have an enabled entry');
    }
    return entry;
};

const renderWithTooltip = (ui: React.ReactElement) => {
    return render(<TooltipProvider>{ui}</TooltipProvider>);
};

describe('AutomationContextMenu', () => {
    const defaultProps = {
        x: 100,
        y: 100,
        beat: 4,
        section: null as 'shape' | 'curve' | null,
        points: [],
        onCurveSelect: vi.fn(),
        onShapeInsert: vi.fn(),
        onClose: vi.fn(),
    };

    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('should render correctly', () => {
        renderWithTooltip(<AutomationContextMenu {...defaultProps} />);
        expect(screen.getByText('Curve Type')).toBeInTheDocument();
        expect(screen.getByText('Insert Shape')).toBeInTheDocument();
    });

    it('should call onCurveSelect when curve option is clicked', () => {
        renderWithTooltip(<AutomationContextMenu {...defaultProps} />);
        const stepOption = screen.getByText(/Step/i);
        fireEvent.click(stepOption);
        expect(defaultProps.onCurveSelect).toHaveBeenCalledWith('step');
    });

    it('keeps the current curve row lit on focus and the other rows quiet', () => {
        const points = [{ beat: 4, value: 0, curve: 'step' as const, tension: 0 }];
        renderWithTooltip(<AutomationContextMenu {...defaultProps} points={points} />);

        const current = screen.getByRole('button', { name: /Step/ });
        expect(current).toHaveClass('text-lit');
        expect(current).not.toHaveClass('focus-visible:text-text-primary');
        expect(screen.getByRole('button', { name: 'Linear' })).toHaveClass('text-text-secondary');
    });

    it('should call onShapeInsert when shape option is clicked', () => {
        renderWithTooltip(<AutomationContextMenu {...defaultProps} />);
        const sineOption = screen.getByText(/Sine/i);
        fireEvent.click(sineOption);
        expect(defaultProps.onShapeInsert).toHaveBeenCalledWith('sine');
    });

    it('should render all curve options', () => {
        renderWithTooltip(<AutomationContextMenu {...defaultProps} />);
        expect(screen.getByText('Linear')).toBeInTheDocument();
        expect(screen.getByText(/Step/i)).toBeInTheDocument();
        expect(screen.getAllByText(/Smooth/i).length).toBeGreaterThan(0);
        expect(screen.getByText('Exponential')).toBeInTheDocument();
    });

    it('should render all shape options', () => {
        renderWithTooltip(<AutomationContextMenu {...defaultProps} />);
        expect(screen.getByText(/Sine/i)).toBeInTheDocument();
        expect(screen.getByText(/Triangle/i)).toBeInTheDocument();
        expect(screen.getByText(/Sawtooth Up/i)).toBeInTheDocument();
        expect(screen.getByText(/Sawtooth Down/i)).toBeInTheDocument();
        expect(screen.getByText(/Square/i)).toBeInTheDocument();
        expect(screen.getByText(/Random/i)).toBeInTheDocument();
    });

    it('keeps all six decorative glyphs outside the shape names', () => {
        renderWithTooltip(<AutomationContextMenu {...defaultProps} section="shape" />);
        for (const name of ['Sine', 'Triangle', 'Sawtooth Up', 'Sawtooth Down', 'Square', 'Random']) {
            const row = screen.getByRole('button', { name });
            expect(row.querySelector('[aria-hidden="true"]')?.parentElement).toHaveClass('absolute', 'size-3');
        }
    });

    it('should only render shape section when section is "shape"', () => {
        renderWithTooltip(<AutomationContextMenu {...defaultProps} section="shape" />);
        expect(screen.queryByText('Curve Type')).not.toBeInTheDocument();
        expect(screen.getByText('Insert Shape')).toBeInTheDocument();
    });

    it('should only render curve section when section is "curve"', () => {
        renderWithTooltip(<AutomationContextMenu {...defaultProps} section="curve" />);
        expect(screen.getByText('Curve Type')).toBeInTheDocument();
        expect(screen.getByText('Insert Shape')).toBeInTheDocument();
    });

    it('should call onClose when background overlay is clicked', () => {
        renderWithTooltip(<AutomationContextMenu {...defaultProps} />);
        const overlay = document.body.querySelector('.fixed.inset-0');
        fireEvent.click(overlay!);
        expect(defaultProps.onClose).toHaveBeenCalled();
    });

    it('takes focus when it opens, so the keyboard reaches its items', () => {
        renderWithTooltip(<AutomationContextMenu {...defaultProps} />);
        expect(firstEnabledMenuEntry(screen.getByRole('menu'))).toHaveFocus();
    });

    it('closes on Escape', () => {
        renderWithTooltip(<AutomationContextMenu {...defaultProps} />);
        fireEvent.keyDown(firstEnabledMenuEntry(screen.getByRole('menu')), { key: 'Escape' });
        expect(defaultProps.onClose).toHaveBeenCalled();
    });

    // The global shortcut layer gates Delete / Backspace on
    // closest('[role="menu"]') (#3618). The menu items are real buttons, so a
    // keydown can originate inside this portal — without a menu-role ancestor
    // it would fall through and delete the clips behind the open menu.
    it('marks the curve of the point under the menu with a fill and a forced-colours foot', () => {
        renderWithTooltip(
            <AutomationContextMenu {...defaultProps} points={[{ beat: 4, value: 0, curve: 'step', tension: 0 }]} />
        );
        const chosen = screen.getByRole('button', { name: /Step/ });
        expect(chosen.className).toContain('bg-lit/10 daw-forced-on');
        expect(screen.getByRole('button', { name: 'Linear' }).className).not.toContain('daw-forced-on');
    });

    it('should give every menu item a [role="menu"] ancestor', () => {
        renderWithTooltip(<AutomationContextMenu {...defaultProps} />);
        expect(screen.getByText('Linear').closest('[role="menu"]')).not.toBeNull();
    });
});
