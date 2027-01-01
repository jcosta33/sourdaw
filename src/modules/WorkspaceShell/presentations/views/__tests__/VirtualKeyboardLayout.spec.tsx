import { type ReactNode } from 'react';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadKeyboardLayoutMap } from '#/infra/keyboardLayout/keyboardLayoutMap';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { triggerLiveNoteOn } from '#/modules/MIDI/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';

import { VirtualKeyboard } from '../VirtualKeyboard';

const workspaceState = {
    virtualKeyboardOctave: 4,
    virtualKeyboardVelocity: 100,
};

const loggerWarn = vi.hoisted(() => vi.fn());

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn(() => workspaceState),
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { warn: loggerWarn },
}));

vi.mock('#/modules/MIDI/useCases', () => ({
    triggerLiveNoteOn: vi.fn(() => Promise.resolve()),
    triggerLiveNoteOff: vi.fn(() => Promise.resolve()),
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    resumeEngine: vi.fn(() => Promise.resolve()),
}));

vi.mock('#/modules/Arrangement/useCases', () => ({
    cancelActiveTimelineGesture: vi.fn(() => false),
}));

vi.mock('#/modules/Arrangement/stores', async () => {
    const { createStore } = await import('#/infra/store/createStore');
    const initialData = { tracks: [], selectedTrackId: null, ghostClips: [] };
    return { defaultTrackState: initialData, trackStore: createStore({ initialData }) };
});

vi.mock('#/modules/WorkspaceShell/useCases/togglePanel/panelToggles/setVirtualKeyboardOctave', () => ({
    setVirtualKeyboardOctave: vi.fn(),
}));

vi.mock('#/modules/WorkspaceShell/useCases/togglePanel/panelToggles/setVirtualKeyboardVelocity', () => ({
    setVirtualKeyboardVelocity: vi.fn(),
}));

type MockButtonProps = {
    children?: ReactNode;
    onClick?: () => void;
    disabled?: boolean;
    'aria-label'?: string;
    'aria-keyshortcuts'?: string;
};

vi.mock('#/components/ui/button', () => ({
    Button: ({
        children,
        onClick,
        disabled,
        'aria-label': ariaLabel,
        'aria-keyshortcuts': ariaKeyshortcuts,
    }: MockButtonProps) => (
        <button onClick={onClick} disabled={disabled} aria-label={ariaLabel} aria-keyshortcuts={ariaKeyshortcuts}>
            {children}
        </button>
    ),
}));

vi.mock('#/components/ui/tooltip', () => ({
    Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
    TooltipContent: ({ children }: { children: ReactNode }) => <span>{children}</span>,
    TooltipTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

type MockSliderProps = {
    value?: number[];
    onValueChange?: (values: number[]) => void;
    'aria-label'?: string;
};

vi.mock('#/components/ui/slider', () => ({
    Slider: ({ value, onValueChange, 'aria-label': ariaLabel }: MockSliderProps) => (
        <span
            role="slider"
            tabIndex={0}
            aria-label={ariaLabel}
            aria-valuenow={value?.[0] ?? 0}
            data-testid="velocity-slider"
            onKeyDown={(event) => {
                if (event.key === 'ArrowRight') {
                    onValueChange?.([(value?.[0] ?? 0) + 1]);
                }
                if (event.key === 'ArrowLeft') {
                    onValueChange?.([(value?.[0] ?? 0) - 1]);
                }
            }}
        />
    ),
}));

function stubNavigatorKeyboard(getLayoutMap: () => Promise<Map<string, string>>): void {
    Object.defineProperty(navigator, 'keyboard', {
        configurable: true,
        value: { getLayoutMap },
    });
}

describe('VirtualKeyboard active keyboard layout labels', () => {
    let projectValueSpy: {
        mockReturnValue: (value: typeof projectStore.value) => unknown;
        mockRestore: () => void;
    } | null = null;

    beforeEach(() => {
        vi.clearAllMocks();
        workspaceState.virtualKeyboardOctave = 4;
        workspaceState.virtualKeyboardVelocity = 100;
        projectValueSpy = vi
            .spyOn(projectStore, 'value', 'get')
            .mockReturnValue({ ...defaultProjectStoreState, loading: false });
    });

    afterEach(async () => {
        cleanup();
        stubNavigatorKeyboard(() => Promise.resolve(new Map()));
        await loadKeyboardLayoutMap();
        Reflect.deleteProperty(navigator, 'keyboard');
        trackStore.set(defaultTrackState);
        projectValueSpy?.mockRestore();
        projectValueSpy = null;
    });

    const panelRegion = (): HTMLElement => screen.getByRole('region', { name: 'Virtual Piano Keyboard' });

    const keyByMidi = (midiNote: number): HTMLElement => {
        const key = panelRegion().querySelector<HTMLElement>(`[data-midi-note="${midiNote}"]`);
        if (key === null) {
            throw new Error(`Expected key for MIDI ${midiNote}`);
        }
        return key;
    };

    const printedLetterForMidi = (midiNote: number): string | null =>
        keyByMidi(midiNote).querySelector('.virtual-keyboard-letter')?.textContent ?? null;

    it('falls back to US labels when navigator.keyboard is absent', () => {
        Reflect.deleteProperty(navigator, 'keyboard');
        render(<VirtualKeyboard />);

        expect(printedLetterForMidi(60)).toBe('A');
        expect(printedLetterForMidi(61)).toBe('W');
        expect(printedLetterForMidi(76)).toBe(';');
        expect(screen.getByRole('button', { name: 'Octave down' })).toHaveTextContent(/^Z$/);
        expect(screen.getByRole('button', { name: 'Octave up' })).toHaveTextContent(/^X$/);
    });

    it('falls back to US labels and logs a warning when getLayoutMap rejects', async () => {
        stubNavigatorKeyboard(() => Promise.reject(new Error('insecure context')));
        render(<VirtualKeyboard />);

        await waitFor(() => {
            expect(loggerWarn).toHaveBeenCalledTimes(1);
        });

        expect(printedLetterForMidi(60)).toBe('A');
        expect(printedLetterForMidi(61)).toBe('W');
        expect(printedLetterForMidi(76)).toBe(';');
        expect(screen.getByRole('button', { name: 'Octave down' })).toHaveTextContent(/^Z$/);
        expect(screen.getByRole('button', { name: 'Octave up' })).toHaveTextContent(/^X$/);
    });

    it('shows AZERTY labels while physical KeyA still plays MIDI 60', async () => {
        stubNavigatorKeyboard(() =>
            Promise.resolve(
                new Map([
                    ['KeyA', 'q'],
                    ['KeyW', 'z'],
                    ['Semicolon', 'm'],
                    ['KeyZ', 'w'],
                    ['KeyX', 'c'],
                ])
            )
        );
        render(<VirtualKeyboard />);

        await waitFor(() => {
            expect(printedLetterForMidi(60)).toBe('Q');
        });

        expect(keyByMidi(60)).toHaveAttribute('aria-keyshortcuts', 'Q');
        expect(printedLetterForMidi(61)).toBe('Z');
        expect(printedLetterForMidi(76)).toBe('M');
        const octaveDown = screen.getByRole('button', { name: 'Octave down' });
        expect(octaveDown).toHaveTextContent(/^W$/);
        expect(octaveDown).toHaveAttribute('aria-keyshortcuts', 'W');
        expect(screen.getByText('Octave down (W)')).toBeInTheDocument();
        const octaveUp = screen.getByRole('button', { name: 'Octave up' });
        expect(octaveUp).toHaveTextContent(/^C$/);
        expect(octaveUp).toHaveAttribute('aria-keyshortcuts', 'C');
        expect(screen.getByText('Octave up (C)')).toBeInTheDocument();

        fireEvent.keyDown(document.body, { code: 'KeyA' });
        expect(triggerLiveNoteOn).toHaveBeenCalledWith(0, 60, 100);
        fireEvent.keyUp(document.body, { code: 'KeyA' });
    });

    it('shows German QWERTZ labels including non-ASCII characters', async () => {
        stubNavigatorKeyboard(() =>
            Promise.resolve(
                new Map([
                    ['KeyY', 'z'],
                    ['KeyZ', 'y'],
                    ['Semicolon', 'ö'],
                ])
            )
        );
        render(<VirtualKeyboard />);

        await waitFor(() => {
            expect(printedLetterForMidi(68)).toBe('Z');
        });

        expect(keyByMidi(68)).toHaveAttribute('aria-keyshortcuts', 'Z');
        expect(printedLetterForMidi(76)).toBe('Ö');
        const octaveDown = screen.getByRole('button', { name: 'Octave down' });
        expect(octaveDown).toHaveTextContent(/^Y$/);
        expect(octaveDown).toHaveAttribute('aria-keyshortcuts', 'Y');
        expect(screen.getByText('Octave down (Y)')).toBeInTheDocument();
    });

    it('refreshes labels and aria-keyshortcuts when window regains focus after a layout change', async () => {
        stubNavigatorKeyboard(() =>
            Promise.resolve(
                new Map([
                    ['KeyA', 'q'],
                    ['KeyZ', 'w'],
                    ['Semicolon', 'm'],
                ])
            )
        );
        render(<VirtualKeyboard />);

        await waitFor(() => {
            expect(printedLetterForMidi(60)).toBe('Q');
        });
        expect(screen.getByRole('button', { name: 'Octave down' })).toHaveAttribute('aria-keyshortcuts', 'W');

        stubNavigatorKeyboard(() =>
            Promise.resolve(
                new Map([
                    ['KeyA', 'a'],
                    ['KeyY', 'z'],
                    ['KeyZ', 'y'],
                    ['Semicolon', 'ö'],
                ])
            )
        );
        act(() => {
            window.dispatchEvent(new FocusEvent('focus'));
        });

        await waitFor(() => {
            expect(printedLetterForMidi(60)).toBe('A');
        });

        expect(keyByMidi(60)).toHaveAttribute('aria-keyshortcuts', 'A');
        expect(printedLetterForMidi(68)).toBe('Z');
        expect(printedLetterForMidi(76)).toBe('Ö');
        const octaveDown = screen.getByRole('button', { name: 'Octave down' });
        expect(octaveDown).toHaveTextContent(/^Y$/);
        expect(octaveDown).toHaveAttribute('aria-keyshortcuts', 'Y');
        expect(screen.getByText('Octave down (Y)')).toBeInTheDocument();
    });

    it('removes the window focus listener when VirtualKeyboard unmounts', async () => {
        const initialLoad = vi.fn(() => Promise.resolve(new Map([['KeyA', 'q']])));
        stubNavigatorKeyboard(initialLoad);
        const { unmount } = render(<VirtualKeyboard />);

        await waitFor(() => {
            expect(printedLetterForMidi(60)).toBe('Q');
        });

        unmount();

        const postUnmountLoad = vi.fn(() => Promise.resolve(new Map([['KeyA', 'a']])));
        stubNavigatorKeyboard(postUnmountLoad);
        window.dispatchEvent(new FocusEvent('focus'));

        expect(postUnmountLoad).not.toHaveBeenCalled();
    });

    it(
        'falls back to US labels for blank or missing entries, trims whitespace, and preserves ß instead of expanding it',
        async () => {
            stubNavigatorKeyboard(() =>
                Promise.resolve(
                    new Map([
                        ['KeyA', ''],
                        ['KeyS', ' s '],
                        ['KeyG', '   '],
                        ['KeyF', 'ß'],
                    ])
                )
            );
            render(<VirtualKeyboard />);

            await waitFor(() => {
                expect(printedLetterForMidi(65)).toBe('ß');
            });

            expect(printedLetterForMidi(60)).toBe('A');
            expect(printedLetterForMidi(62)).toBe('S');
            expect(printedLetterForMidi(64)).toBe('D');
            expect(printedLetterForMidi(67)).toBe('G');
        }
    );
});
