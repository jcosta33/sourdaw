import { type ReactElement, type ReactNode } from 'react';

import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DeviceControlReason } from '../DeviceControlReason';

const content = vi.hoisted(() => ({ collisionBoundary: null as unknown }));

vi.mock('#/components/ui/tooltip', () => ({
    Tooltip: ({ children }: { children: ReactNode }) => children,
    TooltipTrigger: ({ children }: { children: ReactElement }) => children,
    TooltipContent: ({ collisionBoundary }: { collisionBoundary: unknown }) => {
        content.collisionBoundary = collisionBoundary;
        return null;
    },
}));

describe('DeviceControlReason in a device window', () => {
    it('keeps the reason inside the window the control stands in', () => {
        const view = render(
            <div role="dialog">
                <DeviceControlReason reason="Choose another mode to use it.">
                    {() => <button>Knee</button>}
                </DeviceControlReason>
            </div>
        );

        expect(content.collisionBoundary).toBe(view.getByRole('dialog'));
    });
});
