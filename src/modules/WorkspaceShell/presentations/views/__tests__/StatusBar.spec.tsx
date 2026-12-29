import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { useGlobalKeyboardShortcuts } from '#/modules/CommandInterface/presentations/views';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';

import { expectExternalProjectLink } from '../../__tests__/expectExternalProjectLink';
import { StatusBar } from '../StatusBar';

const undoState = vi.hoisted(() => ({
    canUndo: false,
    canRedo: false,
    lastAction: null as { label: string } | null,
    undoCount: 0,
}));
const collab = vi.hoisted<{
    connectionStatus: string;
    isEnabled: boolean;
    isHost: boolean;
    peers: { isConnected: boolean }[];
}>(() => ({
    connectionStatus: 'disconnected',
    isEnabled: false,
    isHost: false,
    peers: [],
}));
const selectionLabel = vi.hoisted(() => ({ value: '' }));
const llmState = vi.hoisted<{ value: Record<string, unknown> }>(() => ({ value: { state: 'idle' } }));
const renderQueueValue = vi.hoisted(() => ({
    entries: [] as Array<{ status: string }>,
    cachedPhraseIds: [],
    phraseStatusMap: {},
}));
const toggleCollaborationPanelMock = vi.hoisted(() => vi.fn());
const toggleUndoHistoryMock = vi.hoisted(() => vi.fn());
const executeUserAppActionMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const originalInnerWidth = window.innerWidth;

const setViewportWidth = (width: number): void => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
};

vi.mock('#/infra/store/useStore', () => ({
    // Distinguish the two useStore calls by their default-value argument:
    // llmStatus defaults to { state: 'idle' }, renderQueue to { entries: ... }.
    useStore: vi.fn((_store: unknown, defaultValue: unknown) => {
        if (typeof defaultValue === 'object' && defaultValue !== null && 'state' in defaultValue) {
            return llmState.value;
        }
        if (typeof defaultValue === 'object' && defaultValue !== null && 'entries' in defaultValue) {
            return renderQueueValue;
        }
        return defaultValue;
    }),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: executeUserAppActionMock,
}));
vi.mock('#/modules/WorkspaceShell/presentations/hooks/useUndoState', () => ({
    useUndoState: () => undoState,
}));
vi.mock('#/modules/WorkspaceShell/presentations/hooks/useCollaborationState', () => ({
    useCollaborationState: () => collab,
}));
vi.mock('#/modules/WorkspaceShell/presentations/hooks/useSelectionLabel', () => ({
    useSelectionLabel: () => selectionLabel.value,
}));
vi.mock('#/modules/WorkspaceShell/presentations/hooks/useStatusBarMetrics', () => ({
    useStatusBarMetrics: () => {},
}));

vi.mock('#/modules/WorkspaceShell/presentations/hooks/useMasterLevel', () => ({
    useMasterLevel: () => {},
}));

vi.mock('#/modules/WorkspaceShell/useCases/togglePanel/panelToggles/toggleCollaborationPanel', () => ({
    toggleCollaborationPanel: toggleCollaborationPanelMock,
}));
vi.mock('#/modules/WorkspaceShell/useCases/togglePanel/panelToggles/toggleUndoHistory', () => ({
    toggleUndoHistory: toggleUndoHistoryMock,
}));

const renderWithTooltip = (ui: React.ReactElement) => {
    return render(<TooltipProvider delayDuration={0}>{ui}</TooltipProvider>);
};

const openAudioStatus = (): HTMLElement => {
    // useStatusBarMetrics is mocked, so the key still wears its pre-tick word.
    fireEvent.click(screen.getByRole('button', { name: 'Audio starting' }));
    return screen.getByRole('dialog', { name: 'Audio status' });
};

const audioKey = (): HTMLElement => screen.getByRole('button', { name: 'Audio starting' });

const statusFooter = (): HTMLElement => screen.getByRole('contentinfo', { name: 'Application status' });

const undoToggle = (): HTMLElement => screen.getByRole('button', { name: /Toggle undo history panel$/ });

/** A mouse press as a browser reports it: the pointer goes down, the button takes focus, then it is clicked. */
const pressByPointer = (button: HTMLElement): void => {
    fireEvent.pointerDown(button);
    act(() => button.focus());
    fireEvent.click(button, { detail: 1 });
};

/** A native button turns Enter or Space into a click with no pointer behind it. */
const pressByKeyboard = (button: HTMLElement): void => {
    act(() => button.focus());
    fireEvent.click(button, { detail: 0 });
};

/** The closed card leaves focus on the page until Radix, or the card in its place, puts it somewhere. */
const waitForFocusToLand = (): Promise<void> => waitFor(() => expect(document.body).not.toHaveFocus());

const audioCard = (): HTMLElement | null => screen.queryByRole('dialog', { name: 'Audio status' });

/** A native button turns a key it was not stopped from taking into a click; jsdom does not. */
const typeOnFocused = (key: string): void => {
    const target = document.activeElement ?? document.body;
    const unclaimed = fireEvent.keyDown(target, { key });
    if (unclaimed && target instanceof HTMLButtonElement) {
        fireEvent.click(target, { detail: 0 });
    }
};

const WithGlobalShortcuts = (): React.ReactElement => {
    useGlobalKeyboardShortcuts();
    return <StatusBar />;
};

const collaborationKey = (): HTMLElement => screen.getByRole('button', { name: /Toggle collaboration panel$/ });

describe('StatusBar', () => {
    beforeEach(() => {
        undoState.canUndo = false;
        undoState.canRedo = false;
        undoState.lastAction = null;
        undoState.undoCount = 0;
        collab.connectionStatus = 'disconnected';
        collab.isEnabled = false;
        collab.isHost = false;
        collab.peers = [];
        selectionLabel.value = '';
        llmState.value = { state: 'idle' };
        renderQueueValue.entries = [];
        toggleCollaborationPanelMock.mockClear();
        toggleUndoHistoryMock.mockClear();
        executeUserAppActionMock.mockClear();
        // Too narrow for the transport bar's meter, so the status bar holds the master output.
        setViewportWidth(1280);
    });

    afterAll(() => {
        setViewportWidth(originalInnerWidth);
    });

    describe('master output readout', () => {
        it('reads "n/a" before the metrics tick, not a dB value', () => {
            // useStatusBarMetrics is mocked to a no-op here, so this is the
            // pre-tick markup: the engine has not wired a meter tap yet and has
            // measured nothing. "−∞ dB" would claim it measured silence.
            renderWithTooltip(<StatusBar />);

            expect(screen.getByText('n/a')).toBeInTheDocument();
            expect(screen.queryByText('−∞ dB')).not.toBeInTheDocument();
        });

        it('leaves the master output to the transport bar from 1296 up', () => {
            setViewportWidth(1296);
            renderWithTooltip(<StatusBar />);

            expect(screen.queryByText('Output', { exact: true })).not.toBeInTheDocument();
            expect(screen.queryByTestId('status-level')).not.toBeInTheDocument();
        });
    });

    describe('master output readout width', () => {
        // The meter writes `${(20 * log10(peak)).toFixed(1)} dB`, with a true minus, for any positive
        // peak. A float32 peak bottoms out near 1.4e-45, which is −897.1 dB, so no readout is wider.
        const widestReadout = '−897.1 dB';

        it('reserves a width in ch that holds the widest level readout', () => {
            renderWithTooltip(<StatusBar />);

            const readout = screen.getByText('n/a');
            const reservedCh = Number(/(?:^|\s)w-\[(\d+)ch\](?:\s|$)/.exec(readout.className)?.[1]);
            expect(reservedCh).toBeGreaterThanOrEqual(widestReadout.length);
        });
    });

    describe('memory readout scoping', () => {
        it('identifies the MEM value as the renderer JavaScript heap, not total usage', () => {
            renderWithTooltip(<StatusBar />);
            openAudioStatus();

            const cluster = screen.getByTitle(/JavaScript heap/);
            expect(cluster).toHaveTextContent('JS MEM');
            expect(screen.getByTitle(/excludes native audio/)).toBe(cluster);
        });
    });

    describe('audio status card', () => {
        it('holds the engine, the load, the device figures and the actions behind one key', () => {
            renderWithTooltip(<StatusBar />);
            expect(screen.queryByRole('dialog', { name: 'Audio status' })).not.toBeInTheDocument();

            const card = openAudioStatus();

            for (const label of ['Engine', 'UI CPU', 'JS MEM', 'AI Model', 'Sample rate', 'Output latency']) {
                expect(card).toHaveTextContent(label);
            }
            for (const name of [/Toggle undo history panel$/, 'Third-party licenses']) {
                expect(within(card).getByRole('button', { name })).toBeInTheDocument();
            }
        });

        it('closes on Escape and gives focus back to its key', async () => {
            renderWithTooltip(<StatusBar />);
            const card = openAudioStatus();

            expect(screen.getByRole('button', { name: 'Audio starting' })).toHaveClass(
                'focus-visible:daw-forced-focus'
            );

            fireEvent.keyDown(card, { key: 'Escape' });

            expect(screen.queryByRole('dialog', { name: 'Audio status' })).not.toBeInTheDocument();
            await waitFor(() => {
                expect(screen.getByRole('button', { name: 'Audio starting' })).toHaveFocus();
            });
        });
    });

    describe('card layout', () => {
        it('draws every metric as the one readout row', () => {
            renderWithTooltip(<StatusBar />);
            const card = openAudioStatus();

            for (const label of ['Engine', 'UI CPU', 'JS MEM', 'AI Model', 'Sample rate', 'Output latency']) {
                const text = within(card).getByText(label);
                expect(text).toHaveClass('text-muted-foreground');
                expect(text.parentElement).toHaveClass('justify-between');
            }
        });

        it('draws the rule over the card actions to both edges', () => {
            renderWithTooltip(<StatusBar />);
            const card = openAudioStatus();

            const licenses = within(card).getByRole('button', { name: 'Third-party licenses' });
            expect(licenses.parentElement?.parentElement).toHaveClass('-mx-2', 'px-2', 'border-t');
        });

        it('gives the links the height of a menu row', () => {
            renderWithTooltip(<StatusBar />);
            const card = openAudioStatus();

            const links = [
                within(card).getByRole('button', { name: 'Third-party licenses' }),
                ...['Source', 'Discussions', 'Report a bug'].map((name) => within(card).getByRole('link', { name })),
            ];
            for (const link of links) {
                expect(link).toHaveClass('h-7');
            }
        });

        it('starts the words of every action at one left edge', () => {
            renderWithTooltip(<StatusBar />);
            const card = openAudioStatus();

            const undo = within(card).getByRole('button', { name: /Toggle undo history panel$/ });
            const licenses = within(card).getByRole('button', { name: 'Third-party licenses' });
            const links = ['Source', 'Discussions', 'Report a bug'].map((name) =>
                within(card).getByRole('link', { name })
            );
            for (const key of [undo, licenses, ...links]) {
                expect(key).toHaveClass('px-2', 'justify-start', 'h-7');
            }
            // One stack holds them all, and reaches out by the inset each key pads its words with.
            const stack = licenses.parentElement;
            expect(stack).toHaveClass('flex-col', '-mx-2');
            expect(undo.parentElement?.parentElement).toBe(stack);
            for (const link of links) {
                expect(link.parentElement).toBe(stack);
            }
        });

        it('starts a short engine word beside the lamp, in the width kept for the running word', () => {
            renderWithTooltip(<StatusBar />);

            expect(screen.getByText('Audio starting').parentElement).toHaveClass('text-start');
        });
    });

    describe('narrow footer', () => {
        it('paints the footer as a shared sheet plate over its 16px text line', () => {
            renderWithTooltip(<StatusBar />);

            const footer = statusFooter();
            expect(footer).toHaveClass('daw-panel-surface', 'rounded-lg', 'min-h-4', 'leading-4');
            expect(footer).not.toHaveClass('h-4');
            expect(footer.firstElementChild).toHaveClass('min-h-4');
        });

        it('draws no compact mode and lets only latency and rate leave', () => {
            setViewportWidth(256);
            renderWithTooltip(<StatusBar />);

            expect(screen.queryByRole('button', { name: 'More application status' })).not.toBeInTheDocument();
            // Each figure leaves with its spoken name, which shares its wrapper.
            expect(screen.getByTestId('status-latency').parentElement).toHaveClass('@max-[900px]:hidden');
            expect(screen.getByTestId('status-sample-rate').parentElement).toHaveClass('@max-[830px]:hidden');
            // The word and its meter leave under 770, where the figure stays. Nothing cuts the warning off.
            expect(screen.getByText('Output')).toHaveClass('@max-[770px]:hidden');
            expect(screen.getByTestId('output-meter-scale')).toHaveClass('@max-[770px]:hidden');
            expect(screen.getByTestId('status-cpu-alert')).toHaveClass('min-w-[10.5ch]');
            expect(screen.getByTestId('status-cpu-alert')).not.toHaveClass('truncate', 'min-w-0');
            // The level in dB never leaves, so nothing from it up to the footer may hide it.
            const footer = screen.getByRole('contentinfo', { name: 'Application status' });
            let ancestor: HTMLElement | null = screen.getByTestId('status-level');
            while (ancestor !== null && ancestor !== footer) {
                expect(ancestor.className).not.toContain('hidden');
                ancestor = ancestor.parentElement;
            }
            expect(screen.getByRole('button', { name: 'Audio starting' })).toHaveAttribute(
                'title',
                'Engine: suspended'
            );
            expect(collaborationKey()).toBeInTheDocument();
        });

        it('wraps onto further lines of its own height instead of cutting words off', () => {
            renderWithTooltip(<StatusBar />);

            const footer = screen.getByRole('contentinfo', { name: 'Application status' });
            expect(footer).toHaveClass('min-h-4', 'leading-4');
            expect(footer).not.toHaveClass('h-4');
            expect(footer.firstElementChild).toHaveClass('flex-wrap', 'min-h-4', 'gap-x-[18px]');
            expect(footer.firstElementChild).not.toHaveClass('h-full');

            for (const key of [screen.getByRole('button', { name: 'Audio starting' }), collaborationKey()]) {
                expect(key).toHaveClass('max-w-full');
                expect(key).not.toHaveClass('min-w-0', 'shrink');
                expect(key.querySelector('.truncate')).toBeNull();
            }
        });

        it('draws the output group in the bar’s own text, as one item', () => {
            renderWithTooltip(<StatusBar />);

            const word = screen.getByText('Output');
            expect(word.getAttribute('class')).toBe('@max-[770px]:hidden');
            const group = word.parentElement;
            expect(group).toHaveAttribute('aria-hidden', 'true');
            expect(group).toHaveClass('shrink-0', 'h-4');
            expect(group?.children[1]).toBe(screen.getByTestId('output-meter-scale'));
            expect(group?.lastElementChild).toBe(screen.getByTestId('status-level'));
            expect(group?.children).toHaveLength(3);
        });

        it('draws the CPU warning in the danger colour', () => {
            renderWithTooltip(<StatusBar />);

            const alert = screen.getByTestId('status-cpu-alert');
            expect(alert).toHaveClass('text-state-danger');
            expect(alert).not.toHaveClass('text-state-warning');
        });

        it('keeps the width of the wider of the starting and running words', () => {
            renderWithTooltip(<StatusBar />);

            const word = screen.getByText('Audio starting');
            expect(word.parentElement).toHaveClass(
                "before:content-['Audio_starting'_/_'']",
                "after:content-['Audio_running'_/_'']"
            );
        });
    });

    describe('AI model', () => {
        it.each([
            [{ state: 'idle' }, 'idle'],
            [{ state: 'loading', progress: 0.42, text: 'Loading' }, 'loading 42%'],
            [{ state: 'generating' }, 'active'],
            [{ state: 'ready', backend: 'webllm', modelId: 'm1' }, 'ready'],
            [{ state: 'error', message: 'Out of GPU memory' }, 'failed'],
        ])('reads the model state %o as "%s" in the card', (state, words) => {
            llmState.value = state;
            renderWithTooltip(<StatusBar />);

            expect(within(openAudioStatus()).getByText(words)).toBeInTheDocument();
        });
    });

    describe('AI render count', () => {
        it('hides the AI Render metric when no renders are active', () => {
            renderWithTooltip(<StatusBar />);
            openAudioStatus();

            expect(screen.queryByText('AI Render')).not.toBeInTheDocument();
        });

        it('shows the active render count when renders are queued/rendering', () => {
            renderQueueValue.entries = [
                { status: 'rendering-browser' },
                { status: 'queued' },
                { status: 'preparing' },
                { status: 'done' },
            ];
            renderWithTooltip(<StatusBar />);
            openAudioStatus();

            // 3 of 4 entries are active (rendering-browser, queued, preparing).
            expect(screen.getByText('3 active')).toBeInTheDocument();
        });
    });

    describe('selection label', () => {
        it('hides the selection label when empty', () => {
            renderWithTooltip(<StatusBar />);
            expect(screen.queryByText('3 clips selected')).not.toBeInTheDocument();
        });

        it('announces the selection without drawing it', () => {
            selectionLabel.value = '3 clips selected';
            renderWithTooltip(<StatusBar />);

            const readout = screen.getByText('3 clips selected');
            expect(readout).toHaveAttribute('role', 'status');
            expect(readout).toHaveClass('sr-only');
        });
    });

    describe('screen-reader exposure', () => {
        it('exposes the footer as a landmark, not as a live region', () => {
            renderWithTooltip(<StatusBar />);

            const footer = screen.getByRole('contentinfo', { name: 'Application status' });
            expect(footer.tagName).toBe('FOOTER');
            expect(footer).not.toHaveAttribute('role', 'status');
        });

        it('scopes the only live region to the selection label', () => {
            selectionLabel.value = '3 clips selected';
            renderWithTooltip(<StatusBar />);
            openAudioStatus();

            const liveRegions = screen.getAllByRole('status');
            expect(liveRegions).toHaveLength(1);
            expect(liveRegions[0]).toHaveTextContent('3 clips selected');
        });

        it('hides the animation-frame-driven meters from the accessibility tree', () => {
            renderWithTooltip(<StatusBar />);

            // useStatusBarMetrics rewrites these text nodes every frame; announcing
            // them drowns out anything the status region was meant to convey.
            expect(screen.getByText('n/a').closest('[aria-hidden="true"]')).not.toBeNull();

            openAudioStatus();
            for (const title of [/Main-thread load estimate/, /JavaScript heap/]) {
                expect(screen.getByTitle(title)).toHaveAttribute('aria-hidden', 'true');
            }
        });

        it.each([
            ['Sample rate', 'status-sample-rate'],
            ['Output latency', 'status-latency'],
        ])('names the bar figure spoken as "%s" outside the figure itself', (name, testId) => {
            renderWithTooltip(<StatusBar />);

            const label = screen.getByText(name);
            const figure = screen.getByTestId(testId);
            expect(label).toHaveClass('sr-only');
            expect(label.nextElementSibling).toBe(figure);
            expect(figure).toHaveTextContent(/^–$/);
        });

        it('names the level on hover, for a bar too narrow to draw its word', () => {
            renderWithTooltip(<StatusBar />);

            expect(screen.getByTestId('status-level')).toHaveAttribute('title', 'Output level');
        });

        it('keeps the stable device readouts exposed to the accessibility tree', () => {
            renderWithTooltip(<StatusBar />);

            // Sample rate is fixed for the session and output latency changes
            // rarely, so neither is meter churn. Hiding them would delete the
            // accessible copy. Dropping role="status" from the footer is what
            // fixed the announcement problem; aria-hidden here is pure loss.
            for (const testId of ['status-sample-rate', 'status-latency']) {
                expect(screen.getByTestId(testId).closest('[aria-hidden="true"]')).toBeNull();
            }
        });

        it('shows no figure before the first metrics tick', () => {
            renderWithTooltip(<StatusBar />);
            const card = openAudioStatus();

            expect(screen.getByTestId('status-sample-rate')).toHaveTextContent(/^–$/);
            expect(screen.getByTestId('status-latency')).toHaveTextContent(/^–$/);
            expect(card).not.toHaveTextContent(/0\s?%|0\s?MB|0\s?kHz|0\.0\s?ms/);
        });
    });

    describe('undo state', () => {
        it('hides the last-action label when there is no undo history', () => {
            renderWithTooltip(<StatusBar />);
            openAudioStatus();

            expect(screen.queryByText(/Last:/)).not.toBeInTheDocument();
        });

        it('shows the last action label when history exists', () => {
            undoState.lastAction = { label: 'Add note' };
            renderWithTooltip(<StatusBar />);
            openAudioStatus();

            expect(screen.getByText('Last: Add note')).toBeInTheDocument();
        });

        it('pluralizes undo count when > 1', () => {
            undoState.undoCount = 3;
            renderWithTooltip(<StatusBar />);
            openAudioStatus();

            expect(screen.getByText(/3 undos/)).toBeInTheDocument();
        });

        it('uses singular undo when count is exactly 1', () => {
            undoState.undoCount = 1;
            renderWithTooltip(<StatusBar />);
            openAudioStatus();

            const btn = screen.getByLabelText('1 undo. Toggle undo history panel');
            expect(btn.textContent).toMatch(/1 undo(?!s)/);
        });

        it('routes the undo history button to toggleUndoHistory', () => {
            renderWithTooltip(<StatusBar />);
            openAudioStatus();

            fireEvent.click(screen.getByLabelText(/Toggle undo history panel$/));
            expect(toggleUndoHistoryMock).toHaveBeenCalledTimes(1);
        });

        it('closes the card from the keyboard and hands focus back to the audio key', async () => {
            renderWithTooltip(<StatusBar />);
            openAudioStatus();
            const undo = screen.getByRole('button', { name: /Toggle undo history panel$/ });
            undo.focus();
            expect(undo).toHaveFocus();

            // A native button turns Enter into a click with no pointer behind it.
            fireEvent.click(undo, { detail: 0 });

            expect(screen.queryByRole('dialog', { name: 'Audio status' })).not.toBeInTheDocument();
            expect(toggleUndoHistoryMock).toHaveBeenCalledTimes(1);
            await waitFor(() => expect(screen.getByRole('button', { name: 'Audio starting' })).toHaveFocus());
        });

        it('moves focus to the status bar after the undo history is toggled by mouse', async () => {
            renderWithTooltip(<StatusBar />);
            pressByPointer(audioKey());

            pressByPointer(undoToggle());

            await waitFor(() => expect(statusFooter()).toHaveFocus());
            expect(audioCard()).not.toBeInTheDocument();
            expect(toggleUndoHistoryMock).toHaveBeenCalledTimes(1);
        });

        it('moves focus to the status bar on Escape when the card was opened by mouse', async () => {
            renderWithTooltip(<StatusBar />);
            pressByPointer(audioKey());

            fireEvent.keyDown(screen.getByRole('dialog', { name: 'Audio status' }), { key: 'Escape' });

            await waitFor(() => expect(statusFooter()).toHaveFocus());
            expect(audioCard()).not.toBeInTheDocument();
        });

        it('hands focus back to the audio key on Escape when the card was opened by keyboard', async () => {
            renderWithTooltip(<StatusBar />);
            pressByKeyboard(audioKey());

            fireEvent.keyDown(screen.getByRole('dialog', { name: 'Audio status' }), { key: 'Escape' });

            await waitFor(() => expect(audioKey()).toHaveFocus());
            expect(audioCard()).not.toBeInTheDocument();
        });

        it('forgets an earlier mouse toggle when the card is next opened by keyboard', async () => {
            renderWithTooltip(<StatusBar />);
            pressByPointer(audioKey());
            pressByPointer(undoToggle());
            await waitForFocusToLand();

            pressByKeyboard(audioKey());
            // The key has the focus before the card decides where it goes, so wait for that decision.
            const focusDecided = vi.fn();
            screen
                .getByRole('dialog', { name: 'Audio status' })
                .addEventListener('focusScope.autoFocusOnUnmount', focusDecided);
            pressByKeyboard(audioKey());

            await waitFor(() => expect(focusDecided).toHaveBeenCalled());
            expect(audioCard()).not.toBeInTheDocument();
            expect(audioKey()).toHaveFocus();
        });

        it('gives Escape back to the key when a keyboard opening follows a mouse toggle', async () => {
            renderWithTooltip(<StatusBar />);
            pressByPointer(audioKey());
            pressByPointer(undoToggle());
            await waitForFocusToLand();

            pressByKeyboard(audioKey());
            fireEvent.keyDown(screen.getByRole('dialog', { name: 'Audio status' }), { key: 'Escape' });

            await waitFor(() => expect(audioKey()).toHaveFocus());
            expect(audioCard()).not.toBeInTheDocument();
        });

        it('hands focus back to the audio key when a card opened by mouse is then used from the keyboard', async () => {
            renderWithTooltip(<StatusBar />);
            pressByPointer(audioKey());
            const card = screen.getByRole('dialog', { name: 'Audio status' });

            fireEvent.keyDown(card, { key: 'Tab' });
            fireEvent.keyDown(card, { key: 'Escape' });

            await waitFor(() => expect(audioKey()).toHaveFocus());
            expect(audioCard()).not.toBeInTheDocument();
        });

        it('moves focus to the status bar when a card opened by keyboard is then pressed by pointer', async () => {
            renderWithTooltip(<StatusBar />);
            pressByKeyboard(audioKey());
            const card = screen.getByRole('dialog', { name: 'Audio status' });

            fireEvent.pointerDown(card);
            fireEvent.keyDown(card, { key: 'Escape' });

            await waitFor(() => expect(statusFooter()).toHaveFocus());
            expect(audioCard()).not.toBeInTheDocument();
        });

        it('keeps what the opening said for a click with no pointer and no key behind it', async () => {
            renderWithTooltip(<StatusBar />);
            pressByPointer(audioKey());

            // Assistive technology clicks without pressing either.
            fireEvent.click(undoToggle(), { detail: 0 });

            await waitFor(() => expect(statusFooter()).toHaveFocus());
            expect(audioCard()).not.toBeInTheDocument();
        });

        it('focuses the card itself on a mouse opening, ahead of the history key', () => {
            renderWithTooltip(<StatusBar />);

            pressByPointer(audioKey());

            const card = screen.getByRole('dialog', { name: 'Audio status' });
            expect(card).toHaveFocus();
            expect(card.querySelector('button, a[href], [tabindex]')).toBe(undoToggle());
        });

        it('focuses the history key on a keyboard opening', () => {
            renderWithTooltip(<StatusBar />);

            pressByKeyboard(audioKey());

            expect(undoToggle()).toHaveFocus();
        });

        it('takes no action on the first Space after a mouse opening', () => {
            // Shortcuts reach the app only with a loaded project and a registered handler.
            projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: true });
            registerHandlerMap({
                togglePlayback: { undoable: false, execute: () => {}, describe: () => ({ label: 'togglePlayback' }) },
            });
            try {
                renderWithTooltip(<WithGlobalShortcuts />);
                pressByPointer(audioKey());

                typeOnFocused(' ');

                expect(toggleUndoHistoryMock).not.toHaveBeenCalled();
                expect(executeUserAppActionMock).not.toHaveBeenCalled();
                expect(audioCard()).toBeInTheDocument();
            } finally {
                clearHandlerRegistry();
                projectStore.set(structuredClone(defaultProjectStoreState));
            }
        });

        it('keeps the status bar out of the focus order until it is handed the focus', () => {
            renderWithTooltip(<StatusBar />);

            // A click on its empty space focuses a footer only if the footer can take focus.
            act(() => statusFooter().focus());

            expect(statusFooter()).not.toHaveFocus();
        });

        it('takes the status bar out of the focus order again once focus has left it', async () => {
            renderWithTooltip(<StatusBar />);
            pressByPointer(audioKey());
            fireEvent.keyDown(screen.getByRole('dialog', { name: 'Audio status' }), { key: 'Escape' });
            await waitFor(() => expect(statusFooter()).toHaveFocus());

            act(() => collaborationKey().focus());
            act(() => statusFooter().focus());

            expect(collaborationKey()).toHaveFocus();
        });

        it('starts nothing on Enter after a mouse close', async () => {
            renderWithTooltip(<StatusBar />);
            pressByPointer(audioKey());
            fireEvent.keyDown(screen.getByRole('dialog', { name: 'Audio status' }), { key: 'Escape' });
            await waitForFocusToLand();

            typeOnFocused('Enter');

            expect(audioCard()).not.toBeInTheDocument();
            expect(toggleCollaborationPanelMock).not.toHaveBeenCalled();
            expect(statusFooter()).toHaveFocus();
        });

        it.each([
            ['Shift alone', { key: 'Shift', shiftKey: true }],
            ['Meta alone, as at the start of Cmd+Tab', { key: 'Meta', metaKey: true }],
            ['Control alone', { key: 'Control', ctrlKey: true }],
            ['Space', { key: ' ' }],
            ['Tab with Cmd', { key: 'Tab', metaKey: true }],
            ['Tab with Ctrl', { key: 'Tab', ctrlKey: true }],
            ['Tab with Alt', { key: 'Tab', altKey: true }],
        ])('keeps a mouse opening a mouse use through %s', async (_keys, press) => {
            renderWithTooltip(<StatusBar />);
            pressByPointer(audioKey());
            const card = screen.getByRole('dialog', { name: 'Audio status' });

            fireEvent.keyDown(card, press);
            fireEvent.keyDown(card, { key: 'Escape' });

            await waitFor(() => expect(statusFooter()).toHaveFocus());
            expect(audioCard()).not.toBeInTheDocument();
        });

        it('keeps Shift+Tab from the card itself inside the card, on its last control', () => {
            renderWithTooltip(<StatusBar />);
            pressByPointer(audioKey());
            const card = screen.getByRole('dialog', { name: 'Audio status' });

            const unclaimed = fireEvent.keyDown(card, { key: 'Tab', shiftKey: true });

            // Left to the browser, the same press would move on from wherever the focus was put.
            expect(unclaimed).toBe(false);
            expect(within(card).getByRole('link', { name: 'Report a bug' })).toHaveFocus();
            expect(audioCard()).toBeInTheDocument();
        });

        it('keeps the status bar focusable through a window switch, until focus really leaves it', async () => {
            renderWithTooltip(<StatusBar />);
            pressByPointer(audioKey());
            fireEvent.keyDown(screen.getByRole('dialog', { name: 'Audio status' }), { key: 'Escape' });
            await waitFor(() => expect(statusFooter()).toHaveFocus());

            // A window switch blurs the footer and leaves it the active element.
            fireEvent.blur(statusFooter());

            expect(statusFooter()).toHaveAttribute('tabindex', '-1');

            act(() => collaborationKey().focus());

            expect(statusFooter()).not.toHaveAttribute('tabindex');
        });

        it('leaves focus on what was pressed outside the card', async () => {
            renderWithTooltip(<StatusBar />);
            const listening = vi.spyOn(document, 'addEventListener');
            pressByPointer(audioKey());
            // Radix watches for outside presses only from a moment after the card opens.
            await waitFor(() => expect(listening).toHaveBeenCalledWith('pointerdown', expect.any(Function)));
            listening.mockRestore();
            // Radix raises this on the card as it decides where focus goes, after the card has gone.
            // The event name is Radix's own: if this wait times out after an upgrade, look for a renamed event.
            const focusDecided = vi.fn();
            screen
                .getByRole('dialog', { name: 'Audio status' })
                .addEventListener('focusScope.autoFocusOnUnmount', focusDecided);

            pressByPointer(collaborationKey());

            await waitFor(() => expect(focusDecided).toHaveBeenCalled());
            expect(audioCard()).not.toBeInTheDocument();
            expect(collaborationKey()).toHaveFocus();
        });

        it('leaves Space to the transport after the undo history is toggled by mouse', async () => {
            // Shortcuts reach the app only with a loaded project and a registered handler.
            projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: true });
            registerHandlerMap({
                togglePlayback: { undoable: false, execute: () => {}, describe: () => ({ label: 'togglePlayback' }) },
            });
            try {
                renderWithTooltip(<WithGlobalShortcuts />);
                pressByPointer(audioKey());
                pressByPointer(undoToggle());
                await waitForFocusToLand();

                fireEvent.keyDown(document.activeElement ?? document.body, { key: ' ', code: 'Space' });

                expect(executeUserAppActionMock).toHaveBeenCalledExactlyOnceWith({ type: 'togglePlayback' });
                expect(audioCard()).not.toBeInTheDocument();
            } finally {
                clearHandlerRegistry();
                projectStore.set(structuredClone(defaultProjectStoreState));
            }
        });

        it('leaves the card open when the licenses row is pressed', () => {
            const open = vi.spyOn(window, 'open').mockImplementation(() => null);
            renderWithTooltip(<StatusBar />);
            openAudioStatus();

            fireEvent.click(screen.getByRole('button', { name: 'Third-party licenses' }));

            expect(screen.getByRole('dialog', { name: 'Audio status' })).toBeInTheDocument();
            open.mockRestore();
        });
    });

    describe('collaboration key', () => {
        it('routes the collaboration button to toggleCollaborationPanel', () => {
            renderWithTooltip(<StatusBar />);
            fireEvent.click(collaborationKey());
            expect(toggleCollaborationPanelMock).toHaveBeenCalledTimes(1);
        });

        it.each([
            ['alone with collaboration off', {}, 'Just you here'],
            [
                'hosting and still waiting for an answer',
                { isEnabled: true, isHost: true, peers: [{ isConnected: false }] },
                'Just you here',
            ],
            [
                'connected to two peers and one that dropped',
                {
                    isEnabled: true,
                    connectionStatus: 'connected',
                    peers: [{ isConnected: true }, { isConnected: true }, { isConnected: false }],
                },
                '3 people here',
            ],
            ['joining', { isEnabled: true, connectionStatus: 'connecting' }, 'Connecting…'],
            ['cut off from the host', { isEnabled: true, connectionStatus: 'disconnected' }, 'Connection lost'],
            ['failed to join', { connectionStatus: 'error' }, 'Join failed'],
            ['in a session that errored', { isEnabled: true, connectionStatus: 'error' }, 'Connection lost'],
        ])('says it when %s', (_situation, facts, words) => {
            Object.assign(collab, facts);
            renderWithTooltip(<StatusBar />);

            const key = collaborationKey();
            expect(key).toHaveTextContent(words);
            expect(key).toHaveAccessibleName(`${words}. Toggle collaboration panel`);
            expect(key).toHaveAttribute('title', words);
            expect(key).toHaveAttribute('data-testid', 'toggle-collaboration');
        });
    });

    describe('legal notice', () => {
        it('opens the shipped third-party notice', () => {
            const open = vi.spyOn(window, 'open').mockImplementation(() => null);
            renderWithTooltip(<StatusBar />);
            openAudioStatus();

            fireEvent.click(screen.getByRole('button', { name: 'Third-party licenses' }));

            expect(open).toHaveBeenCalledWith('/legal/THIRD-PARTY-NOTICES.md', '_blank');
            open.mockRestore();
        });
    });

    describe('project links', () => {
        it('offers source, discussions, and bug reporting in the audio status card', () => {
            renderWithTooltip(<StatusBar />);
            openAudioStatus();

            expect(screen.getAllByRole('link').map((link) => link.textContent)).toEqual(
                expect.arrayContaining(['Source', 'Discussions', 'Report a bug'])
            );
            expectExternalProjectLink(
                screen.getByRole('link', { name: 'Source' }),
                'https://github.com/jcosta33/sourdaw'
            );
            expectExternalProjectLink(
                screen.getByRole('link', { name: 'Discussions' }),
                'https://github.com/jcosta33/sourdaw/discussions'
            );
            expectExternalProjectLink(
                screen.getByRole('link', { name: 'Report a bug' }),
                'https://github.com/jcosta33/sourdaw/discussions/categories/bugs'
            );
        });
    });
});
