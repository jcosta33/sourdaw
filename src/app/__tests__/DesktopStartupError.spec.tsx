import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DesktopStartupError } from '../DesktopStartupError';

describe('DesktopStartupError', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('explains the fatal desktop startup failure and offers reload recovery', () => {
        const reload = vi.fn();

        render(<DesktopStartupError onReload={reload} />);

        expect(screen.getByRole('alert')).toHaveAccessibleName('Sourdaw could not start');
        expect(screen.getByText(/desktop connection did not load/i)).toBeVisible();

        fireEvent.click(screen.getByRole('button', { name: 'Reload Sourdaw' }));

        expect(reload).toHaveBeenCalledOnce();
    });

    it.each([
        { shell: 'the browser', userAgent: 'Mozilla/5.0 (Macintosh)', strips: 0 },
        { shell: 'the desktop app on macOS', userAgent: 'Mozilla/5.0 (Macintosh) Electron/45.0.0', strips: 1 },
        { shell: 'the desktop app on Linux', userAgent: 'Mozilla/5.0 (X11; Linux) Electron/45.0.0', strips: 1 },
        { shell: 'the desktop app on Windows', userAgent: 'Mozilla/5.0 (Windows NT 10.0) Electron/45.0.0', strips: 0 },
    ])('gives $shell a strip to move the window by only where it needs one', ({ userAgent, strips }) => {
        vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent);

        const { container } = render(<DesktopStartupError onReload={vi.fn()} />);

        expect(container.querySelectorAll('[data-title-strip]')).toHaveLength(strips);
    });

    it('marks its strip as a part the window can be dragged by', () => {
        vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (X11; Linux) Electron/45.0.0');

        const { container } = render(<DesktopStartupError onReload={vi.fn()} />);

        expect(container.querySelector('[data-title-strip]')).toHaveClass('desktop-titlebar-region--frameless');
    });
});
