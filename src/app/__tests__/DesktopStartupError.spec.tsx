import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { logger } from '#/infra/logger/appLogger';

import { DesktopStartupError } from '../DesktopStartupError';

const mocks = vi.hoisted(() => ({ windowChromeControls: vi.fn<() => { frameless: boolean }>() }));

vi.mock('#/modules/WorkspaceShell/presentations/views', () => ({
    UnlitTitleStrip: () => <div data-title-strip data-testid="window-button-strip" />,
}));

vi.mock('#/modules/WorkspaceShell/useCases', () => ({ windowChromeControls: mocks.windowChromeControls }));

const LINUX_DESKTOP = 'Mozilla/5.0 (X11; Linux) Electron/45.0.0';
const MAC_DESKTOP = 'Mozilla/5.0 (Macintosh) Electron/45.0.0';

describe('DesktopStartupError', () => {
    beforeEach(() => {
        mocks.windowChromeControls.mockReset();
        mocks.windowChromeControls.mockReturnValue({ frameless: false });
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('explains the fatal desktop startup failure and offers reload recovery', () => {
        const reload = vi.fn();

        render(<DesktopStartupError onReload={reload} />);

        expect(screen.getByRole('alert')).toHaveAccessibleName('Sourdaw could not start');
        expect(screen.getByText(/desktop connection did not load/i)).toBeVisible();
        expect(screen.getByRole('button', { name: 'Reload Sourdaw' })).toHaveAttribute('data-size', 'lg');

        fireEvent.click(screen.getByRole('button', { name: 'Reload Sourdaw' }));

        expect(reload).toHaveBeenCalledOnce();
    });

    it.each([
        { shell: 'the browser', userAgent: 'Mozilla/5.0 (Macintosh)', strips: 0 },
        { shell: 'the desktop app on macOS', userAgent: MAC_DESKTOP, strips: 1 },
        { shell: 'the desktop app on Linux', userAgent: LINUX_DESKTOP, strips: 1 },
        { shell: 'the desktop app on Windows', userAgent: 'Mozilla/5.0 (Windows NT 10.0) Electron/45.0.0', strips: 0 },
    ])('gives $shell a strip to move the window by only where it needs one', ({ userAgent, strips }) => {
        vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent);

        const { container } = render(<DesktopStartupError onReload={vi.fn()} />);

        expect(container.querySelectorAll('[data-title-strip]')).toHaveLength(strips);
    });

    it('marks its strip as a part the window can be dragged by', () => {
        vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(LINUX_DESKTOP);

        const { container } = render(<DesktopStartupError onReload={vi.fn()} />);

        expect(container.querySelector('[data-title-strip]')).toHaveClass('desktop-titlebar-region--frameless');
    });

    it('swaps in the strip with the window buttons on a frameless Linux window', async () => {
        vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(LINUX_DESKTOP);
        mocks.windowChromeControls.mockReturnValue({ frameless: true });

        const { container } = render(<DesktopStartupError onReload={vi.fn()} />);

        expect(await screen.findByTestId('window-button-strip')).toBeInTheDocument();
        expect(container.querySelectorAll('[data-title-strip]')).toHaveLength(1);
    });

    it.each([
        { window: 'a framed Linux window', userAgent: LINUX_DESKTOP, frameless: false, asks: 1 },
        { window: 'a macOS window', userAgent: MAC_DESKTOP, frameless: true, asks: 0 },
    ])('keeps the bare strip on $window', async ({ userAgent, frameless, asks }) => {
        vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent);
        mocks.windowChromeControls.mockReturnValue({ frameless });

        const { container } = render(<DesktopStartupError onReload={vi.fn()} />);
        await act(async () => {
            await vi.dynamicImportSettled();
        });

        expect(mocks.windowChromeControls).toHaveBeenCalledTimes(asks);
        expect(screen.queryByTestId('window-button-strip')).not.toBeInTheDocument();
        expect(container.querySelectorAll('[data-title-strip]')).toHaveLength(1);
    });

    it('keeps the bare strip and warns when the window buttons cannot be drawn', async () => {
        vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(LINUX_DESKTOP);
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        const failure = new Error('No window chrome');
        mocks.windowChromeControls.mockImplementation(() => {
            throw failure;
        });

        const { container } = render(<DesktopStartupError onReload={vi.fn()} />);

        await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('The window buttons did not load', failure));
        expect(container.querySelectorAll('[data-title-strip]')).toHaveLength(1);
        expect(screen.queryByTestId('window-button-strip')).not.toBeInTheDocument();
    });
});
