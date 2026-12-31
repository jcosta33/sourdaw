import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { DawSettingGroup, DawSettingRow } from '../DawSettingRow';

describe('DawSettingRow', () => {
    it('shows the name, the control and the caption', () => {
        render(
            <DawSettingRow label="Input" caption="Waiting">
                <button type="button">Choose</button>
            </DawSettingRow>
        );

        expect(screen.getByText('Input')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Choose' })).toBeInTheDocument();
        expect(screen.getByText('Waiting')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'About Input' })).not.toBeInTheDocument();
    });

    it('puts the fact behind an icon and keeps it as a description a control can point at', () => {
        render(
            <DawSettingRow label="Output" info={{ id: 'fact', text: 'A fact.' }}>
                <button type="button" aria-describedby="fact">
                    Choose
                </button>
            </DawSettingRow>
        );

        expect(screen.getByRole('button', { name: 'About Output' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Choose' })).toHaveAccessibleDescription('A fact.');
    });

    it('draws a hairline only between one group and the next', () => {
        render(
            <DawSettingGroup>
                <span>Row</span>
            </DawSettingGroup>
        );

        expect(screen.getByText('Row').parentElement).toHaveClass('not-first:border-t', 'not-first:border-border');
    });
});
