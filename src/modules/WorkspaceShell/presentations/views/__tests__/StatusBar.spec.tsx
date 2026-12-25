import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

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
        setViewportWidth(1440);
    });

    afterAll(() => {
        setViewportWidth(originalInnerWidth);
    });

    describe('master output readout', () => {
        it('reads "n/a" before the metrics tick, not a dB value', () => {
            // useStatusBarMetrics is mocked to a no-op here, so this is the
            // pre-tick markup: the engine has not wired a meter tap yet and has
            // measured nothing. "-∞ dB" would claim it measured silence.
            renderWithTooltip(<StatusBar />);

            expect(screen.getByText('n/a')).toBeInTheDocument();
            expect(screen.queryByText('-∞ dB')).not.toBeInTheDocument();
        });
    });

    describe('master output readout width', () => {
        // The hook writes `${(20 * log10(peak)).toFixed(1)} dB` for any positive peak. A float32 peak
        // bottoms out near 1.4e-45, which is -897.1 dB, so no readout is wider than this.
        const widestReadout = '-897.1 dB';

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
    });

    describe('narrow footer', () => {
        it('draws no compact mode and lets only latency, rate and the drawn meter leave', () => {
            setViewportWidth(256);
            renderWithTooltip(<StatusBar />);

            expect(screen.queryByRole('button', { name: 'More application status' })).not.toBeInTheDocument();
            // Each figure leaves with its spoken name, which shares its wrapper.
            expect(screen.getByTestId('status-latency').parentElement).toHaveClass('@max-[900px]:hidden');
            expect(screen.getByTestId('status-sample-rate').parentElement).toHaveClass('@max-[830px]:hidden');
            expect(screen.getByText('Out')).toHaveClass('@max-[770px]:hidden');
            expect(screen.getByTestId('status-cpu-alert')).toHaveClass('min-w-0', 'truncate');
            expect(screen.getByTestId('status-cpu-alert')).not.toHaveClass('shrink-0');
            // The level in dB never leaves, so nothing from it up to the footer may hide it.
            const footer = screen.getByRole('contentinfo', { name: 'Application status' });
            let ancestor: HTMLElement | null = screen.getByTestId('status-level');
            while (ancestor !== null && ancestor !== footer) {
                expect(ancestor.className).not.toContain('hidden');
                ancestor = ancestor.parentElement;
            }
            expect(screen.getByRole('button', { name: 'Audio starting' })).toBeInTheDocument();
            expect(collaborationKey()).toBeInTheDocument();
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
