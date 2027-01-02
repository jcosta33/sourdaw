import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { type SafeStartPromptState } from '../../../models/SafeStartPrompt';
import { SafeStartDialog } from '../SafeStartDialog';

function createHandlers() {
    return {
        onOpenWithoutPlugins: vi.fn(),
        onOpenWithoutCrashingPlugins: vi.fn(),
        onOpenNormally: vi.fn(),
        onGoToStartScreen: vi.fn(),
    };
}

describe('SafeStartDialog', () => {
    afterEach(() => {
        cleanup();
    });

    it('shows the crashing plugin name, four recovery choices, and invokes each handler on crash with 1 plugin', () => {
        const handlers = createHandlers();
        const prompt: SafeStartPromptState = {
            reason: 'crash',
            projectId: 'proj-1',
            projectName: 'Night Session',
            loadingPlugins: [{ instanceId: 'inst-1', pluginId: 'vst3:crasher', pluginName: 'CrashSynth' }],
        };

        render(<SafeStartDialog prompt={prompt} {...handlers} />);

        const dialog = screen.getByRole('dialog', { name: 'Safe Start' });
        expect(dialog).toHaveTextContent('Night Session');
        expect(dialog).toHaveTextContent('CrashSynth');

        fireEvent.click(screen.getByRole('button', { name: 'Open without CrashSynth' }));
        expect(handlers.onOpenWithoutCrashingPlugins).toHaveBeenCalledTimes(1);

        fireEvent.click(screen.getByRole('button', { name: 'Open without plug-ins' }));
        expect(handlers.onOpenWithoutPlugins).toHaveBeenCalledTimes(1);

        fireEvent.click(screen.getByRole('button', { name: 'Open normally' }));
        expect(handlers.onOpenNormally).toHaveBeenCalledTimes(1);

        fireEvent.click(screen.getByRole('button', { name: 'Go to start screen' }));
        expect(handlers.onGoToStartScreen).toHaveBeenCalledTimes(1);
    });

    it('deduplicates multiple crashing instances of the same plugin in the skip button label', () => {
        const handlers = createHandlers();
        const prompt: SafeStartPromptState = {
            reason: 'crash',
            loadingPlugins: [
                { instanceId: 'inst-1', pluginId: 'vst3:crasher', pluginName: 'CrashSynth' },
                { instanceId: 'inst-2', pluginId: 'vst3:crasher', pluginName: 'CrashSynth' },
            ],
        };

        render(<SafeStartDialog prompt={prompt} {...handlers} />);

        expect(screen.getByRole('button', { name: 'Open without CrashSynth' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /CrashSynth and CrashSynth/ })).not.toBeInTheDocument();
    });

    it('summarizes multiple crashing plugins cleanly on the targeted skip button', () => {
        const handlers = createHandlers();
        const prompt: SafeStartPromptState = {
            reason: 'crash',
            loadingPlugins: [
                { instanceId: 'inst-1', pluginId: 'p1', pluginName: 'AlphaVerb' },
                { instanceId: 'inst-2', pluginId: 'p2', pluginName: 'BetaComp' },
                { instanceId: 'inst-3', pluginId: 'p3', pluginName: 'GammaEQ' },
            ],
        };

        render(<SafeStartDialog prompt={prompt} {...handlers} />);

        const skipPluginsBtn = screen.getByRole('button', { name: 'Open without AlphaVerb and 2 other plug-ins' });
        fireEvent.click(skipPluginsBtn);
        expect(handlers.onOpenWithoutCrashingPlugins).toHaveBeenCalledTimes(1);
    });

    it('omits the targeted plugin button when a project-only crash marker has no loading plugins', () => {
        const handlers = createHandlers();
        const prompt: SafeStartPromptState = {
            reason: 'crash',
            projectId: 'proj-2',
            projectName: 'Heavy Mix',
            loadingPlugins: [],
        };

        render(<SafeStartDialog prompt={prompt} {...handlers} />);

        expect(screen.getByRole('dialog', { name: 'Safe Start' })).toHaveTextContent('Heavy Mix');
        expect(screen.getAllByRole('button')).toHaveLength(3);
        const openWithoutPluginsButton = screen.getByRole('button', { name: 'Open without plug-ins' });
        expect(openWithoutPluginsButton).toHaveAttribute('data-variant', 'primary');
        expect(screen.getByRole('button', { name: 'Open normally' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Go to start screen' })).toBeInTheDocument();
    });

    it('renders user-requested safe start copy and the three choices', () => {
        const handlers = createHandlers();
        const prompt: SafeStartPromptState = {
            reason: 'user-requested',
            loadingPlugins: [],
        };

        render(<SafeStartDialog prompt={prompt} {...handlers} />);

        const dialog = screen.getByRole('dialog', { name: 'Safe Start' });
        expect(dialog).toHaveTextContent('Safe Start was requested for this launch.');
        expect(screen.getAllByRole('button')).toHaveLength(3);
        fireEvent.click(screen.getByRole('button', { name: 'Open without plug-ins' }));
        expect(handlers.onOpenWithoutPlugins).toHaveBeenCalledTimes(1);
    });

    it('omits project-opening attribution when projectOpen is false for a mid-session plugin crash', () => {
        const handlers = createHandlers();
        const prompt: SafeStartPromptState = {
            reason: 'crash',
            projectOpen: false,
            projectName: 'Stale Project',
            loadingPlugins: [{ instanceId: 'inst-1', pluginId: 'vst3:crasher', pluginName: 'CrashSynth' }],
        };

        render(<SafeStartDialog prompt={prompt} {...handlers} />);

        const dialog = screen.getByRole('dialog', { name: 'Safe Start' });
        expect(dialog).toHaveTextContent('while loading CrashSynth.');
        expect(dialog).not.toHaveTextContent('while opening');
        expect(dialog).not.toHaveTextContent('Stale Project');
    });

    it('shows Save diagnostic report… on crash and omits it on user-requested safe start', () => {
        const handlers = createHandlers();
        const onSaveDiagnosticReport = vi.fn();

        render(
            <SafeStartDialog
                prompt={{
                    reason: 'crash',
                    loadingPlugins: [{ instanceId: 'inst-1', pluginId: 'vst3:crasher', pluginName: 'CrashSynth' }],
                }}
                {...handlers}
                onSaveDiagnosticReport={onSaveDiagnosticReport}
            />
        );

        fireEvent.click(screen.getByRole('button', { name: 'Save diagnostic report…' }));
        expect(onSaveDiagnosticReport).toHaveBeenCalledTimes(1);

        cleanup();

        render(
            <SafeStartDialog
                prompt={{ reason: 'user-requested', loadingPlugins: [] }}
                {...handlers}
                onSaveDiagnosticReport={onSaveDiagnosticReport}
            />
        );

        expect(screen.queryByRole('button', { name: 'Save diagnostic report…' })).not.toBeInTheDocument();
    });
});
