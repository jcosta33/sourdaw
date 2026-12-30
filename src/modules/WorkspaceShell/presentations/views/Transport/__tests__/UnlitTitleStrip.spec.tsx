import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { UnlitTitleStrip } from '../UnlitTitleStrip';

const mocks = vi.hoisted(() => ({
    frameless: false,
    windowControlsOverlay: false,
    toggleMaximize: vi.fn<() => Promise<boolean>>(),
}));

vi.mock('../../../../useCases/windowChrome', () => ({
    windowChromeControls: () => ({
        frameless: mocks.frameless,
        windowControlsOverlay: mocks.windowControlsOverlay,
        minimize: vi.fn(),
        toggleMaximize: mocks.toggleMaximize,
        close: vi.fn(),
        isMaximized: () => Promise.resolve(false),
        listenMaximized: () => () => {},
    }),
}));

describe('UnlitTitleStrip', () => {
    beforeEach(() => {
        mocks.frameless = false;
        mocks.windowControlsOverlay = false;
        mocks.toggleMaximize.mockReset();
        mocks.toggleMaximize.mockResolvedValue(true);
    });

    it('draws nothing where the window is not moved by its content', () => {
        const { container } = render(<UnlitTitleStrip />);

        expect(container).toBeEmptyDOMElement();
    });

    it('leaves the overlaid native buttons alone and draws none of its own', () => {
        mocks.windowControlsOverlay = true;
        render(<UnlitTitleStrip />);

        fireEvent.doubleClick(screen.getByTestId('unlit-title-strip'));

        expect(screen.queryByRole('button')).not.toBeInTheDocument();
        expect(mocks.toggleMaximize).not.toHaveBeenCalled();
    });

    it('carries the window buttons of a frameless window and maximizes it on a double click', async () => {
        mocks.frameless = true;
        render(<UnlitTitleStrip />);

        expect(await screen.findByRole('button', { name: 'Maximize window' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Close window' })).toBeInTheDocument();

        fireEvent.doubleClick(screen.getByTestId('unlit-title-strip'));

        expect(mocks.toggleMaximize).toHaveBeenCalledOnce();
    });
});
