import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DawUtilitySection } from '../DawUtilitySection';

describe('DawUtilitySection', () => {
    it('renders a semantic section with stable title, header, then body order', () => {
        render(
            <DawUtilitySection data-testid="utility-section" title="Inputs" bodyClassName="body-hook">
                <span>body</span>
            </DawUtilitySection>
        );

        const section = screen.getByTestId('utility-section');
        const header = section.children.item(0);
        const headerContent = header?.children.item(0);
        const body = section.children.item(1);

        expect(section.tagName).toBe('SECTION');
        expect(section).toHaveClass('rounded-md', 'border', 'border-transparent');
        expect(section).not.toHaveClass('daw-recess');
        expect(section.children).toHaveLength(2);
        expect(header).toHaveClass(
            'flex',
            'items-center',
            'justify-between',
            'gap-2',
            'border-b',
            'border-border-soft',
            'px-2.5',
            'py-2'
        );
        expect(headerContent?.children).toHaveLength(1);
        expect(headerContent).toHaveTextContent('Inputs');
        expect(body).toHaveClass('body-hook', 'px-2.5', 'py-2');
        expect(body).toHaveTextContent('body');
    });

    it('renders the title in the name tone', () => {
        render(<DawUtilitySection title="Inputs">body</DawUtilitySection>);
        const title = screen.getByText('Inputs');

        expect(title).toHaveClass('text-text-name');
        expect(title).not.toHaveClass('text-text-tertiary');
    });

    it('preserves title, detail, actions, then body order when optional slots are present', () => {
        render(
            <DawUtilitySection
                data-testid="utility-section"
                title="Inputs"
                detail={<span>2 active</span>}
                actions={<button type="button">Add</button>}
            >
                <span>body</span>
            </DawUtilitySection>
        );

        const section = screen.getByTestId('utility-section');
        const header = section.children.item(0);
        const headerContent = header?.children.item(0);
        const actions = header?.children.item(1);
        const body = section.children.item(1);

        expect(Array.from(headerContent?.children ?? [], (child) => child.textContent)).toEqual(['Inputs', '2 active']);
        expect(actions).toHaveClass('shrink-0');
        expect(actions).toHaveTextContent('Add');
        expect(body).toHaveTextContent('body');
    });

    it('keeps a stable header when only actions are supplied', () => {
        render(
            <DawUtilitySection title="Inputs" actions={<button type="button">Add</button>}>
                body
            </DawUtilitySection>
        );

        expect(screen.queryByText('2 active')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Add' })).toBeInTheDocument();
        expect(screen.getByText('Inputs')).toBeInTheDocument();
        expect(screen.getByText('body')).toBeInTheDocument();
    });

    it('forwards native props, events, and styles', () => {
        const handleClick = vi.fn();

        render(
            <DawUtilitySection
                data-testid="utility-section"
                data-state="ready"
                aria-label="Input analysis"
                style={{ minHeight: '180px' }}
                onClick={handleClick}
                title="Inputs"
            >
                body
            </DawUtilitySection>
        );

        const section = screen.getByRole('region', { name: 'Input analysis' });

        expect(section).toHaveAttribute('data-state', 'ready');
        expect(section).toHaveStyle({ minHeight: '180px' });

        fireEvent.click(section);
        expect(handleClick).toHaveBeenCalledOnce();
    });

    it('lets caller classes override section and body presentation hooks', () => {
        render(
            <DawUtilitySection
                data-testid="utility-section"
                title="Inputs"
                className="rounded-none border-0 bg-black shadow-none"
                bodyClassName="body-hook px-6 py-5"
            >
                body
            </DawUtilitySection>
        );

        const section = screen.getByTestId('utility-section');
        const body = section.children.item(1);

        expect(section).toHaveClass('rounded-none', 'border-0', 'bg-black', 'shadow-none');
        expect(section).not.toHaveClass('rounded-md');
        expect(section).not.toHaveClass('border');
        expect(section).not.toHaveClass('daw-recess');
        expect(body).toHaveClass('body-hook', 'px-6', 'py-5');
        expect(body).not.toHaveClass('px-2.5');
        expect(body).not.toHaveClass('py-2');
    });
});
