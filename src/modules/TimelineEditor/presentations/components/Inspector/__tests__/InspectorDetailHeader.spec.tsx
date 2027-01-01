import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { InspectorDetailHeader } from '../InspectorDetailHeader';

describe('InspectorDetailHeader', () => {
    it('should call onBack when back is activated', () => {
        const onBack = vi.fn();
        render(<InspectorDetailHeader title="Details" onBack={onBack} backLabel="Go back to list" />);
        fireEvent.click(screen.getByRole('button', { name: 'Go back to list' }));
        expect(onBack).toHaveBeenCalledTimes(1);
    });
});

describe('InspectorDetailHeader — title and back label', () => {
    it('renders the title content', () => {
        render(<InspectorDetailHeader title="My Inspector" onBack={vi.fn()} backLabel="Back" />);
        expect(screen.getByText('My Inspector')).toBeTruthy();
    });

    it('uses backLabel as the back button aria-label', () => {
        render(<InspectorDetailHeader title="X" onBack={vi.fn()} backLabel="Return to tracks" />);
        const button = screen.getByRole('button');
        expect(button.getAttribute('aria-label')).toBe('Return to tracks');
    });
});

describe('InspectorDetailHeader — back line with its parent', () => {
    it('names the back button with the parent name it shows', () => {
        render(<InspectorDetailHeader title="X" onBack={vi.fn()} backLabel="Back to track" parentName="Lead Vocal" />);
        const back = screen.getByRole('button');
        expect(back).toHaveTextContent('Lead Vocal');
        expect(back).toHaveAccessibleName('Back to track Lead Vocal');
    });

    it('leaves room past the last letter of the back line for its focus ring', () => {
        render(<InspectorDetailHeader title="X" onBack={vi.fn()} backLabel="Back to track" parentName="Lead Vocal" />);
        expect(screen.getByRole('button')).toHaveClass('pr-1', '-ml-1');
    });
});

describe('InspectorDetailHeader — actions slot', () => {
    it('renders the actions slot when provided', () => {
        render(
            <InspectorDetailHeader
                title="X"
                onBack={vi.fn()}
                backLabel="Back"
                actions={<button type="button">Action</button>}
            />
        );
        expect(screen.getByRole('button', { name: 'Action' })).toBeTruthy();
    });

    it('omits the actions slot when not provided', () => {
        render(<InspectorDetailHeader title="X" onBack={vi.fn()} backLabel="Back" />);
        // Only the back button should exist
        expect(screen.getAllByRole('button')).toHaveLength(1);
    });
});
