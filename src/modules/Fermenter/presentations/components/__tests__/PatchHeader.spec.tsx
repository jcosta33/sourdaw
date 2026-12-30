import { createRef } from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { PatchHeader } from '../PatchHeader';

// The shared setup stubs the tooltip out; these cases observe the real one.
vi.unmock('#/components/ui/tooltip');

const REASON = 'Load a preset to compare it with your patch.';
const KEY_NAMES = ['Show patch A', 'Show patch B'] as const;

function renderHeader(activeSlot: 'a' | 'b' | null) {
    const onShowSlot = vi.fn();
    render(
        <PatchHeader
            patchName="Rye"
            modified={false}
            compactStatus={false}
            tabs={null}
            canStepPreset
            onStepPreset={vi.fn()}
            presetList={{ id: 'presets', open: false, onToggle: vi.fn() }}
            presetsKeyRef={createRef<HTMLButtonElement>()}
            onSave={() => true}
            onReset={vi.fn()}
            onRandomize={vi.fn()}
            activeSlot={activeSlot}
            onShowSlot={onShowSlot}
        />,
        { wrapper: TooltipProvider }
    );
    return { onShowSlot };
}

const key = (name: string): HTMLElement => screen.getByRole('button', { name });

describe('the compare keys with nothing to compare', () => {
    it.each(KEY_NAMES)('keep %s focusable, announced as disabled and described by the reason', (name) => {
        renderHeader(null);

        key(name).focus();

        expect(key(name)).toHaveFocus();
        expect(key(name)).not.toBeDisabled();
        expect(key(name)).toHaveAttribute('aria-disabled', 'true');
        expect(key(name)).toHaveAccessibleDescription(REASON);
    });

    it.each(KEY_NAMES)('show the reason when %s takes the keyboard focus', async (name) => {
        renderHeader(null);

        fireEvent.focus(key(name));

        expect(await screen.findByRole('tooltip')).toHaveTextContent(REASON);
    });

    it.each(KEY_NAMES)('do nothing on a press of %s', (name) => {
        const { onShowSlot } = renderHeader(null);

        fireEvent.click(key(name));

        expect(onShowSlot).not.toHaveBeenCalled();
    });

    it.each(KEY_NAMES)('draw %s as an unavailable key that no pointer brightens', (name) => {
        renderHeader(null);

        expect(key(name)).toHaveClass(
            'cursor-default',
            'text-label-unavailable',
            'hover:text-label-unavailable',
            'hover:bg-transparent',
            'forced-colors:text-[GrayText]'
        );
        expect(key(name)).not.toHaveClass('cursor-pointer');
        expect(key(name)).not.toHaveClass('hover:text-choice');
    });

    it.each([
        ['Show patch A', 'a'],
        ['Show patch B', 'b'],
    ] as const)('leave %s live while there is something to compare', (name, slot) => {
        const { onShowSlot } = renderHeader('a');

        expect(key(name)).not.toHaveAttribute('aria-disabled');
        expect(key(name)).toBeEnabled();
        expect(key(name)).not.toHaveAttribute('aria-describedby');
        expect(key(name)).toHaveClass('cursor-pointer');

        fireEvent.click(key(name));

        expect(onShowSlot).toHaveBeenCalledExactlyOnceWith(slot);
    });
});
