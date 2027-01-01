import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Container } from '#/infra/di/Container';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import {
    aiBackendPreferenceStore,
    hostedLlmProviderStatusStore,
    llmStatusStore,
    machineMemoryStore,
} from '#/modules/AiRuntime/stores';
import { configureCloudProvider, removeCloudProvider } from '#/modules/AiRuntime/useCases';
import { capabilityStore } from '#/modules/BrowserAi/stores';
import { detectCapabilities } from '#/modules/BrowserAi/useCases';
import { defaultTransportState, recordingStartStore, transportStore } from '#/modules/Transport/stores';

import { pickedLocalModelStore } from '../../../../stores/pickedLocalModelStore';
import { LlmStatusBadge } from '../LlmStatusBadge';

import type { listOfferedLocalModels } from '#/modules/AiRuntime/useCases';

type CapabilityReport = Extract<NonNullable<typeof capabilityStore.value>, { phase: 'done' }>['report'];

type MachineMemoryReading = Parameters<typeof listOfferedLocalModels>[0];

const openPreferencesSection = vi.hoisted(() => vi.fn());

vi.mock('../../../../useCases/dialogs/openPreferencesSection', () => ({ openPreferencesSection }));

// Stands in for the model a real load would have left on the engine; null reads the engine's own.
const engine = vi.hoisted((): { lastLoadedModelId: string | null } => ({ lastLoadedModelId: null }));

vi.mock('#/modules/AiRuntime/useCases', async (importOriginal) => {
    const original = await importOriginal<typeof import('#/modules/AiRuntime/useCases')>();
    return { ...original, getActiveModelId: () => engine.lastLoadedModelId ?? original.getActiveModelId() };
});

// The backend is never stubbed: the badge resolves it through the real admission
// chain, so the capability report is the only input that decides what it renders.
const verifiedWebGpuReport = {
    capability: 'supported' as const,
    webGpu: { status: 'supported' as const },
    webGpuTier: 'not-measured' as const,
    crossOriginIsolated: true,
    workerAvailable: true,
    opfsAvailable: true,
    inference: { status: 'not-measured' as const, reason: 'not-requested' as const },
    detectedAt: 0,
};

const noAdapterReport = {
    ...verifiedWebGpuReport,
    capability: 'unsupported-browser' as const,
    webGpu: { status: 'unavailable' as const, reason: 'adapter-unavailable' as const },
    inference: { status: 'not-measured' as const, reason: 'no-webgpu' as const },
};

function renderBadge(): void {
    render(<LlmStatusBadge status={{ state: 'idle' }} onLoad={vi.fn()} />);
}

describe('LlmStatusBadge', () => {
    beforeEach(() => {
        capabilityStore.set({ phase: 'idle' });
        transportStore.set(defaultTransportState);
        recordingStartStore.set(false);
        aiBackendPreferenceStore.set('auto');
        // Settled, so the badge's mount-time read is a no-op for cases that are not about the reading.
        machineMemoryStore.set({ state: 'unavailable' });
        engine.lastLoadedModelId = null;
        pickedLocalModelStore.set({ modelId: null });
    });

    afterEach(() => {
        Container.clear();
        transportStore.set(defaultTransportState);
        recordingStartStore.set(false);
        aiBackendPreferenceStore.set('auto');
    });

    it('reports that availability is still being checked while detection is pending', () => {
        capabilityStore.set({ phase: 'detecting' });

        renderBadge();

        expect(screen.getByText('Checking AI availability')).toBeInTheDocument();
        expect(screen.queryByText('AI unavailable')).not.toBeInTheDocument();
    });

    it('reports AI unavailable once detection settles without a usable adapter', () => {
        capabilityStore.set({ phase: 'done', report: noAdapterReport });

        renderBadge();

        expect(screen.getByText('AI unavailable')).toHaveAttribute('title', 'No configured AI backend is available');
        expect(screen.queryByRole('button', { name: 'Load AI' })).not.toBeInTheDocument();
    });

    it('shows the timeout message with Check again and transitions to Load AI on retry without reload', async () => {
        const detectCapabilitiesRepo = vi
            .fn<(input: { forceRefresh: boolean; measureInference: boolean }) => Promise<CapabilityReport>>()
            .mockResolvedValue(verifiedWebGpuReport);
        injectDependencies(detectCapabilities, {
            logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
            detectCapabilitiesRepo,
        });
        capabilityStore.set({ phase: 'timed-out' });

        renderBadge();

        expect(screen.getByText("Couldn't check the graphics card yet.")).toBeInTheDocument();
        expect(screen.queryByText('AI unavailable')).not.toBeInTheDocument();
        const checkAgainButton = screen.getByRole('button', { name: 'Check again' });
        expect(checkAgainButton).toBeEnabled();

        await act(async () => {
            fireEvent.click(checkAgainButton);
        });

        expect(detectCapabilitiesRepo).toHaveBeenCalledExactlyOnceWith({
            forceRefresh: true,
            measureInference: false,
        });
        expect(screen.getByRole('button', { name: 'Load AI' })).toBeInTheDocument();
        expect(screen.queryByText("Couldn't check the graphics card yet.")).not.toBeInTheDocument();
    });

    it.each([
        ['playback', () => transportStore.set({ ...defaultTransportState, isPlaying: true })],
        ['recording', () => transportStore.set({ ...defaultTransportState, isRecording: true })],
        ['recording start', () => recordingStartStore.set(true)],
    ])('disables Check again during %s', (_label, enterBusyState) => {
        capabilityStore.set({ phase: 'timed-out' });
        enterBusyState();

        renderBadge();

        const checkAgainButton = screen.getByRole('button', { name: 'Check again' });
        expect(checkAgainButton).toBeDisabled();
        expect(checkAgainButton).toHaveAttribute(
            'title',
            'Stop playback or recording before checking the graphics card'
        );
    });

    it('keeps Hosted AI reachable when the startup GPU probe timed out', async () => {
        capabilityStore.set({ phase: 'timed-out' });
        await act(async () => {
            await configureCloudProvider({
                provider: 'openai-compatible',
                model: 'local-hosted-model',
                baseUrl: 'http://localhost:1234/v1',
                authentication: 'none',
                apiKey: '',
            });
        });
        aiBackendPreferenceStore.set('cloud');
        try {
            renderBadge();

            expect(screen.getByRole('button', { name: 'Hosted AI' })).toBeInTheDocument();
            expect(screen.queryByText("Couldn't check the graphics card yet.")).not.toBeInTheDocument();
        } finally {
            aiBackendPreferenceStore.set('auto');
            await act(async () => {
                await removeCloudProvider();
            });
        }
    });

    it('replaces the checking state with the load affordance when detection admits a device', () => {
        capabilityStore.set({ phase: 'detecting' });
        renderBadge();
        expect(screen.getByText('Checking AI availability')).toBeInTheDocument();

        act(() => {
            capabilityStore.set({ phase: 'done', report: verifiedWebGpuReport });
        });

        expect(screen.queryByText('Checking AI availability')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Load AI' })).toBeInTheDocument();

        // The panel must describe the backend the badge just admitted: an
        // offer to load AI over a panel that still knows no backend is the
        // stale half of a two-answer availability read.
        fireEvent.click(screen.getByRole('button', { name: 'Load AI' }));
        expect(screen.getByRole('button', { name: /^Pro/ })).toBeInTheDocument();
    });

    it('names the selected model on the download button and states what downloading does', () => {
        capabilityStore.set({ phase: 'done', report: verifiedWebGpuReport });
        renderBadge();

        fireEvent.click(screen.getByRole('button', { name: 'Load AI' }));

        const downloadButton = screen.getByRole('button', { name: /^Download and load/ });
        const consentLine = screen.getByText(/^Downloads and verifies this model/);
        const consent = 'Downloads and verifies this model for private use in this browser.';
        expect(downloadButton).toHaveTextContent('Download and load Standard');
        expect(consentLine).toHaveTextContent(`${consent} It needs ~4.3 GB of GPU memory.`);
        expect(screen.getByText('Runs on this computer')).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: /^Pro/ }));
        expect(downloadButton).toHaveTextContent('Download and load Pro');
        expect(consentLine).toHaveTextContent(`${consent} It needs ~10.3 GB of GPU memory.`);

        fireEvent.click(screen.getByRole('button', { name: /^Light/ }));
        expect(downloadButton).toHaveTextContent('Download and load Light');
        expect(consentLine).toHaveTextContent(`${consent} It needs ~2.7 GB of GPU memory.`);
    });

    it('calls onLoad and closes the popover when the download button is clicked in idle state', () => {
        const onLoad = vi.fn();
        capabilityStore.set({ phase: 'done', report: verifiedWebGpuReport });
        render(<LlmStatusBadge status={{ state: 'idle' }} onLoad={onLoad} />);

        fireEvent.click(screen.getByRole('button', { name: 'Load AI' }));
        const downloadButton = screen.getByRole('button', { name: /^Download and load/ });
        expect(downloadButton).toBeInTheDocument();

        fireEvent.click(downloadButton);
        expect(onLoad).toHaveBeenCalled();
        expect(screen.queryByRole('button', { name: /^Download and load/ })).not.toBeInTheDocument();
    });

    it('opens the ready-state popover with the loaded model and an unload key that unloads', () => {
        llmStatusStore.set({ state: 'ready', backend: 'webllm', modelId: 'webllm-llama-3-8b' });
        render(
            <LlmStatusBadge
                status={{ state: 'ready', backend: 'webllm', modelId: 'webllm-llama-3-8b' }}
                onLoad={vi.fn()}
            />
        );

        const readyButton = screen.getByRole('button', { name: 'AI Ready' });
        expect(readyButton).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Unload' })).not.toBeInTheDocument();

        fireEvent.click(readyButton);
        expect(screen.getByRole('dialog', { name: 'AI Model Status' })).toBeInTheDocument();
        expect(screen.getByText('webllm-llama-3-8b is loaded')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Unload' }));

        expect(llmStatusStore.value).toEqual({ state: 'idle' });
        expect(screen.queryByRole('dialog', { name: 'AI Model Status' })).not.toBeInTheDocument();
    });

    describe('the model menu', () => {
        // Throws unless exactly one row says it is chosen.
        const chosenRow = (): HTMLElement =>
            within(screen.getByRole('group', { name: 'Local models' })).getByRole('button', { pressed: true });

        beforeEach(() => {
            capabilityStore.set({ phase: 'done', report: verifiedWebGpuReport });
            aiBackendPreferenceStore.set('auto');
            hostedLlmProviderStatusStore.set(null);
            openPreferencesSection.mockClear();
        });

        it('marks a clicked row, which is a native button, without loading it', () => {
            const onLoad = vi.fn();
            render(<LlmStatusBadge status={{ state: 'idle' }} onLoad={onLoad} />);
            fireEvent.click(screen.getByRole('button', { name: 'Load AI' }));
            const standard = screen.getByRole('button', { name: /^Standard/ });

            // A native button turns Enter and Space into this click.
            expect(standard.tagName).toBe('BUTTON');
            standard.focus();
            expect(standard).toHaveFocus();
            fireEvent.click(standard);

            expect(chosenRow()).toBe(standard);
            expect(onLoad).not.toHaveBeenCalled();
        });

        it('opens the AI section of Preferences for a hosted model and closes', () => {
            render(<LlmStatusBadge status={{ state: 'idle' }} onLoad={vi.fn()} />);
            fireEvent.click(screen.getByRole('button', { name: 'Load AI' }));

            fireEvent.click(screen.getByRole('button', { name: 'Use a hosted model…' }));

            expect(openPreferencesSection).toHaveBeenCalledWith({ section: 'ai' });
            expect(screen.queryByRole('dialog', { name: 'AI Model Setup' })).not.toBeInTheDocument();
        });

        it('keeps the unload key while another row is picked for the next load', () => {
            const onLoad = vi.fn();
            const { rerender } = render(
                <LlmStatusBadge
                    status={{ state: 'ready', backend: 'webllm', modelId: 'Qwen3-8B-q4f16_1-MLC' }}
                    onLoad={onLoad}
                />
            );
            fireEvent.click(screen.getByRole('button', { name: 'AI Ready' }));
            expect(chosenRow()).toHaveAccessibleName(/^Pro/);

            fireEvent.click(screen.getByRole('button', { name: /^Standard/ }));

            expect(chosenRow()).toHaveAccessibleName(/^Standard/);
            expect(screen.getByText('Pro is loaded, ~10.3 GB')).toBeInTheDocument();
            expect(screen.queryByRole('button', { name: /^Download and load/ })).not.toBeInTheDocument();
            expect(onLoad).not.toHaveBeenCalled();

            fireEvent.click(screen.getByRole('button', { name: 'Unload' }));
            rerender(<LlmStatusBadge status={{ state: 'idle' }} onLoad={onLoad} />);
            fireEvent.click(screen.getByRole('button', { name: 'Load AI' }));

            expect(screen.getByRole('button', { name: 'Download and load Standard' })).toBeInTheDocument();
        });

        it('still marks a row picked while a model is loaded after the menu is closed and reopened', () => {
            render(
                <LlmStatusBadge
                    status={{ state: 'ready', backend: 'webllm', modelId: 'Qwen3-8B-q4f16_1-MLC' }}
                    onLoad={vi.fn()}
                />
            );
            const trigger = screen.getByRole('button', { name: 'AI Ready' });
            fireEvent.click(trigger);
            fireEvent.click(screen.getByRole('button', { name: /^Standard/ }));

            fireEvent.click(trigger);
            expect(screen.queryByRole('dialog', { name: 'AI Model Status' })).not.toBeInTheDocument();
            fireEvent.click(trigger);

            expect(chosenRow()).toHaveAccessibleName(/^Standard/);
        });

        it('keeps the just unloaded model marked and reloads it when no row was picked', () => {
            const light = 'Qwen3-1.7B-q4f16_1-MLC';
            const ready = { state: 'ready' as const, backend: 'webllm' as const, modelId: light };
            llmStatusStore.set({ state: 'idle' });
            const { rerender } = render(<LlmStatusBadge status={{ state: 'idle' }} onLoad={vi.fn()} />);
            // A load started elsewhere, after this badge mounted.
            engine.lastLoadedModelId = light;
            act(() => {
                llmStatusStore.set(ready);
            });
            rerender(<LlmStatusBadge status={ready} onLoad={vi.fn()} />);
            fireEvent.click(screen.getByRole('button', { name: 'AI Ready' }));

            fireEvent.click(screen.getByRole('button', { name: 'Unload' }));
            rerender(<LlmStatusBadge status={{ state: 'idle' }} onLoad={vi.fn()} />);
            fireEvent.click(screen.getByRole('button', { name: 'Load AI' }));

            expect(chosenRow()).toHaveAccessibleName(/^Light/);
            expect(screen.getByRole('button', { name: 'Download and load Light' })).toBeInTheDocument();
        });

        it('names the hosted provider and model, with no local rows and no download key', async () => {
            await act(async () => {
                await configureCloudProvider({
                    provider: 'openai-compatible',
                    model: 'local-hosted-model',
                    baseUrl: 'http://localhost:1234/v1',
                    authentication: 'none',
                    apiKey: '',
                });
            });
            aiBackendPreferenceStore.set('cloud');
            try {
                const { rerender } = render(<LlmStatusBadge status={{ state: 'idle' }} onLoad={vi.fn()} />);
                fireEvent.click(screen.getByRole('button', { name: 'Hosted AI' }));

                expect(screen.getByText('OpenAI-compatible · local-hosted-model')).toBeInTheDocument();
                expect(screen.getByRole('dialog')).toHaveTextContent(
                    'Configured credentials are verified on the first request.'
                );
                expect(screen.queryByRole('group', { name: 'Local models' })).not.toBeInTheDocument();
                expect(screen.queryByRole('button', { name: /^Download and load/ })).not.toBeInTheDocument();
                expect(screen.queryByRole('button', { name: 'Unload' })).not.toBeInTheDocument();

                rerender(
                    <LlmStatusBadge
                        status={{ state: 'ready', backend: 'cloud', modelId: 'local-hosted-model' }}
                        onLoad={vi.fn()}
                    />
                );

                expect(screen.getByRole('button', { name: 'Unload' })).toBeInTheDocument();
                expect(screen.queryByText(/is loaded/)).not.toBeInTheDocument();
            } finally {
                aiBackendPreferenceStore.set('auto');
                await act(async () => {
                    await removeCloudProvider();
                });
            }
        });
    });

    describe('the local models this machine can run', () => {
        const light = /^Light/;
        const standard = /^Standard/;
        const pro = /^Pro/;
        const large = /^Large/;

        async function openPicker(reading: MachineMemoryReading, onLoad = vi.fn()): Promise<void> {
            capabilityStore.set({ phase: 'done', report: verifiedWebGpuReport });
            machineMemoryStore.set(reading);
            await act(async () => {
                render(<LlmStatusBadge status={{ state: 'idle' }} onLoad={onLoad} />);
            });
            if (reading.state === 'unread') {
                // The mount-time read must really run and settle, not be assumed.
                await waitFor(() => expect(machineMemoryStore.value).toEqual({ state: 'unavailable' }));
            }
            fireEvent.click(screen.getByRole('button', { name: 'Load AI' }));
        }

        it.each([
            {
                label: '8 GB clears Light and Standard only',
                bytes: 8_000_000_000,
                listed: [light, standard],
                hidden: [pro, large],
            },
            {
                label: '16 GB clears Light, Standard and Pro',
                bytes: 16_000_000_000,
                listed: [light, standard, pro],
                hidden: [large],
            },
            {
                label: '64 GB clears every tier',
                bytes: 64_000_000_000,
                listed: [light, standard, pro, large],
                hidden: [],
            },
            {
                label: 'exactly the Large figure clears Large',
                bytes: 42_100_000_000,
                listed: [light, standard, pro, large],
                hidden: [],
            },
            {
                label: 'one byte under the Large figure does not',
                bytes: 42_099_999_999,
                listed: [light, standard, pro],
                hidden: [large],
            },
            {
                label: 'exactly the Pro figure clears Pro',
                bytes: 10_300_000_000,
                listed: [light, standard, pro],
                hidden: [large],
            },
            {
                label: 'one byte under the Pro figure does not',
                bytes: 10_299_999_999,
                listed: [light, standard],
                hidden: [pro, large],
            },
            {
                label: 'exactly the Standard figure clears Standard',
                bytes: 4_300_000_000,
                listed: [light, standard],
                hidden: [pro, large],
            },
            {
                label: 'one byte under the Standard figure does not',
                bytes: 4_299_999_999,
                listed: [light],
                hidden: [standard, pro, large],
            },
        ])('lists only what the reported memory clears: $label', async ({ bytes, listed, hidden }) => {
            await openPicker({ state: 'known', totalBytes: bytes, gpuBudgetBytes: bytes });

            for (const name of listed) {
                expect(screen.getByRole('button', { name })).toBeInTheDocument();
            }
            for (const name of hidden) {
                expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
            }
        });

        it.each([
            { label: 'unavailable', reading: { state: 'unavailable' } as const },
            { label: 'unread', reading: { state: 'unread' } as const },
        ])('lists every shipped tier with its download and use when the reading is $label', async ({ reading }) => {
            await openPicker(reading);

            const lightRow = screen.getByRole('button', { name: light });
            expect(lightRow).toHaveTextContent('~0.99 GB');
            expect(lightRow).toHaveTextContent('Fast local chat and MIDI ideas');
            const standardRow = screen.getByRole('button', { name: standard });
            expect(standardRow).toHaveTextContent('~2.28 GB');
            expect(standardRow).toHaveTextContent('Balanced local chat and MIDI ideas');
            const proRow = screen.getByRole('button', { name: pro });
            expect(proRow).toHaveTextContent('~4.63 GB');
            expect(proRow).toHaveTextContent('Larger context for local chat and MIDI ideas');
            expect(screen.getByRole('dialog')).toHaveTextContent('Local models chat; hosted models edit the project.');
            expect(screen.queryByText(/Plans project edits/i)).not.toBeInTheDocument();
            expect(screen.queryByText(/Recommended/i)).not.toBeInTheDocument();
            expect(screen.queryByRole('button', { name: large })).not.toBeInTheDocument();
        });

        it('lists the Large model for local chat and MIDI ideas, with its memory figure', async () => {
            await openPicker({ state: 'known', totalBytes: 64_000_000_000, gpuBudgetBytes: 48_000_000_000 });

            const row = screen.getByRole('button', { name: large });
            expect(row).toHaveTextContent('Local chat and MIDI ideas. Needs ~42.1 GB of GPU memory');
            expect(row).toHaveTextContent('~31.80 GB');
        });

        describe('the Llama 3.1 Community License duties', () => {
            const builtWithLlama = /Built with Llama/;
            const licenceName = /Llama 3\.1 Community License/;
            const attribution =
                'Llama 3.1 is licensed under the Llama 3.1 Community License, Copyright © Meta Platforms, Inc. All Rights Reserved.';
            const consent = 'Downloads and verifies this model for private use in this browser.';

            it('shows the notice on the Large row and in the consent line once Large is selected', async () => {
                await openPicker({ state: 'known', totalBytes: 64_000_000_000, gpuBudgetBytes: 48_000_000_000 });

                const row = screen.getByRole('button', { name: large });
                expect(row).toHaveTextContent(builtWithLlama);
                expect(row).toHaveTextContent(licenceName);
                expect(row).toHaveTextContent(attribution);

                fireEvent.click(row);

                expect(screen.getByRole('button', { name: 'Download and load Large' })).toBeInTheDocument();
                const consentLine = screen.getByText(new RegExp(`^${consent.replace('.', '\\.')}`));
                expect(consentLine).toHaveTextContent(builtWithLlama);
                expect(consentLine).toHaveTextContent(licenceName);
                expect(consentLine).toHaveTextContent(attribution);
            });

            it('keeps the notice off the Qwen rows and their consent line', async () => {
                await openPicker({ state: 'known', totalBytes: 64_000_000_000, gpuBudgetBytes: 48_000_000_000 });

                for (const name of [light, standard, pro]) {
                    expect(screen.getByRole('button', { name })).not.toHaveTextContent(builtWithLlama);
                }
                fireEvent.click(screen.getByRole('button', { name: pro }));
                const consentLine = screen.getByText(`${consent} It needs ~10.3 GB of GPU memory.`);
                expect(consentLine).not.toHaveTextContent(builtWithLlama);
                expect(consentLine).not.toHaveTextContent(licenceName);
            });

            it('is carried by the open-source inventory entry that ships the model', () => {
                const inventory = JSON.parse(
                    readFileSync(resolve(__dirname, '../../../../../../../release/open-source-inventory.json'), 'utf8')
                ) as { surfaces: Array<{ id: string; paths: string[]; obligations: string[] }> };
                const surface = inventory.surfaces.find((entry) => entry.id === 'webllm-qwen-artifacts');

                expect(surface?.paths).toContain('public/legal/Llama-3.1-LICENSE.txt');
                const obligations = surface?.obligations.join('\n') ?? '';
                expect(obligations).toMatch(builtWithLlama);
                expect(obligations).toMatch(licenceName);
            });

            it('opens the legal notices, license and acceptable use policy directly from the Large selection', async () => {
                await openPicker({ state: 'known', totalBytes: 64_000_000_000, gpuBudgetBytes: 48_000_000_000 });
                fireEvent.click(screen.getByRole('button', { name: large }));

                const legalNotices = screen.getByRole('button', { name: 'Legal notices' });
                const licenseButton = screen.getByRole('button', { name: 'Llama 3.1 license' });
                const policyButton = screen.getByRole('button', { name: 'Acceptable Use Policy' });

                const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
                try {
                    fireEvent.click(legalNotices);
                    expect(openSpy).toHaveBeenCalledWith('/legal/THIRD-PARTY-NOTICES.md', '_blank');

                    fireEvent.click(licenseButton);
                    expect(openSpy).toHaveBeenCalledWith('/legal/Llama-3.1-LICENSE.txt', '_blank');

                    fireEvent.click(policyButton);
                    expect(openSpy).toHaveBeenCalledWith('/legal/Llama-3.1-ACCEPTABLE-USE-POLICY.txt', '_blank');
                } finally {
                    openSpy.mockRestore();
                }
            });

            it('does not render the Llama direct license buttons for a Qwen selection', async () => {
                await openPicker({ state: 'known', totalBytes: 64_000_000_000, gpuBudgetBytes: 48_000_000_000 });
                fireEvent.click(screen.getByRole('button', { name: pro }));

                expect(screen.queryByRole('button', { name: 'Llama 3.1 license' })).toBeNull();
                expect(screen.queryByRole('button', { name: 'Acceptable Use Policy' })).toBeNull();
                expect(screen.queryByRole('button', { name: 'Legal notices' })).toBeNull();
            });

            it('styles the model-row license notice with legible size and contrast classes', async () => {
                await openPicker({ state: 'known', totalBytes: 64_000_000_000, gpuBudgetBytes: 48_000_000_000 });

                // Unit test asserts the class tokens; rendered legibility is verified in the app.
                const row = screen.getByRole('button', { name: large });
                const notice = within(row).getByText(builtWithLlama);
                expect(notice).toHaveClass('text-caption', 'text-text-tertiary');
                expect(notice).not.toHaveClass('text-[9px]');
                expect(notice.className).not.toContain('text-text-tertiary/');
            });
        });

        it('selects the largest offered model, not the unoffered default, and loads that one', async () => {
            const onLoad = vi.fn();
            await openPicker({ state: 'known', totalBytes: 8_000_000_000, gpuBudgetBytes: null }, onLoad);

            const downloadButton = screen.getByRole('button', { name: /^Download and load/ });
            expect(downloadButton).toHaveTextContent('Download and load Standard');

            fireEvent.click(downloadButton);
            expect(onLoad).toHaveBeenCalledWith('Qwen3-4B-q4f16_1-MLC');
        });

        it('states the machine memory and offers no download when no local model fits', async () => {
            await openPicker({ state: 'known', totalBytes: 1_000_000_000, gpuBudgetBytes: null });

            expect(screen.getByText(/1\.0 GB of memory, and no local model fits/)).toBeInTheDocument();
            expect(screen.queryByRole('button', { name: /^Download and load/ })).not.toBeInTheDocument();
            expect(screen.queryByRole('button', { name: light })).not.toBeInTheDocument();
        });

        it('names the GPU memory, not the larger RAM, when the GPU budget is what excludes every model', async () => {
            await openPicker({ state: 'known', totalBytes: 64_000_000_000, gpuBudgetBytes: 1_000_000_000 });

            expect(screen.getByText(/GPU can hold 1\.0 GB, and no local model fits/)).toBeInTheDocument();
            expect(screen.queryByText(/64\.0 GB of memory/)).not.toBeInTheDocument();
            expect(screen.queryByRole('button', { name: /^Download and load/ })).not.toBeInTheDocument();
        });
    });

    describe('loads started from the badge go through the offered selection', () => {
        const errorStatus = { state: 'error' as const, message: 'The model download failed.' };

        beforeEach(() => {
            capabilityStore.set({ phase: 'done', report: verifiedWebGpuReport });
            aiBackendPreferenceStore.set('auto');
            hostedLlmProviderStatusStore.set(null);
        });

        // The engine's active model id is the Pro default, which is not what the
        // picker selects on an 8 GB machine.
        it('retries with the largest offered model, not the unoffered active default, on an 8 GB machine', () => {
            machineMemoryStore.set({ state: 'known', totalBytes: 8_000_000_000, gpuBudgetBytes: null });
            const onLoad = vi.fn();
            render(<LlmStatusBadge status={errorStatus} onLoad={onLoad} />);

            fireEvent.click(screen.getByRole('button', { name: 'Retry Model Download' }));

            expect(onLoad).toHaveBeenCalledWith('Qwen3-4B-q4f16_1-MLC');
        });

        it('retries a Qwen model directly on a 64 GB machine, as it always did', () => {
            machineMemoryStore.set({ state: 'known', totalBytes: 64_000_000_000, gpuBudgetBytes: 48_000_000_000 });
            const onLoad = vi.fn();
            render(<LlmStatusBadge status={errorStatus} onLoad={onLoad} />);

            fireEvent.click(screen.getByRole('button', { name: 'Retry Model Download' }));

            expect(onLoad).toHaveBeenCalledWith('Qwen3-4B-q4f16_1-MLC');
            expect(screen.queryByText(/Built with Llama/)).not.toBeInTheDocument();
        });

        it('shows the Llama notice before retrying the Large download, and loads only on its key', async () => {
            machineMemoryStore.set({ state: 'known', totalBytes: 64_000_000_000, gpuBudgetBytes: 48_000_000_000 });
            const onLoad = vi.fn();
            const { rerender } = render(<LlmStatusBadge status={{ state: 'idle' }} onLoad={onLoad} />);
            fireEvent.click(screen.getByRole('button', { name: 'Load AI' }));
            fireEvent.click(screen.getByRole('button', { name: /^Large/ }));
            // The first attempt closes the panel, as it does for a user; it then fails.
            fireEvent.click(screen.getByRole('button', { name: 'Download and load Large' }));
            onLoad.mockClear();
            rerender(<LlmStatusBadge status={errorStatus} onLoad={onLoad} />);

            fireEvent.click(await screen.findByRole('button', { name: 'Retry Model Download' }));

            expect(onLoad).not.toHaveBeenCalled();
            const consentLine = screen.getByText(/^Downloads and verifies this model for private use/);
            expect(consentLine).toHaveTextContent(/Built with Llama/);
            expect(consentLine).toHaveTextContent(/Llama 3\.1 Community License/);
            expect(consentLine).toHaveTextContent(
                'Llama 3.1 is licensed under the Llama 3.1 Community License, Copyright © Meta Platforms, Inc. All Rights Reserved.'
            );
            expect(screen.getByRole('alert')).toHaveTextContent('The model download failed.');
            // This failure names no model, so the key does not claim to retry one.
            expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();

            fireEvent.click(screen.getByRole('button', { name: 'Download and load Large' }));

            expect(onLoad).toHaveBeenCalledTimes(1);
            expect(onLoad).toHaveBeenCalledWith('Llama-3.1-70B-Instruct-q3f16_1-MLC');
        });

        it('keeps the retry menu and its consent when another row is picked after a failed Large load', () => {
            machineMemoryStore.set({ state: 'known', totalBytes: 64_000_000_000, gpuBudgetBytes: 48_000_000_000 });
            const onLoad = vi.fn();
            const { rerender } = render(<LlmStatusBadge status={{ state: 'idle' }} onLoad={onLoad} />);
            fireEvent.click(screen.getByRole('button', { name: 'Load AI' }));
            fireEvent.click(screen.getByRole('button', { name: /^Large/ }));
            fireEvent.click(screen.getByRole('button', { name: 'Download and load Large' }));
            onLoad.mockClear();
            rerender(<LlmStatusBadge status={errorStatus} onLoad={onLoad} />);
            const trigger = screen.getByRole('button', { name: 'Retry Model Download' });
            fireEvent.click(trigger);

            fireEvent.click(screen.getByRole('button', { name: /^Pro/ }));

            expect(screen.getByRole('button', { name: 'Download and load Pro' })).toBeInTheDocument();
            expect(screen.getByText(/^Downloads and verifies this model/)).toHaveTextContent(
                'It needs ~10.3 GB of GPU memory.'
            );

            // Closed, the trigger opens the menu again rather than downloading.
            fireEvent.click(trigger);
            expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
            fireEvent.click(screen.getByRole('button', { name: 'Retry Model Download' }));
            expect(onLoad).not.toHaveBeenCalled();
            fireEvent.click(screen.getByRole('button', { name: 'Download and load Pro' }));
            expect(onLoad).toHaveBeenCalledExactlyOnceWith('Qwen3-8B-q4f16_1-MLC');

            rerender(<LlmStatusBadge status={{ state: 'loading', progress: 0, text: 'Loading' }} onLoad={onLoad} />);
            rerender(
                <LlmStatusBadge
                    status={{ state: 'ready', backend: 'webllm', modelId: 'Qwen3-8B-q4f16_1-MLC' }}
                    onLoad={onLoad}
                />
            );

            expect(screen.getByRole('button', { name: 'AI Ready' })).toBeInTheDocument();
            expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        });

        it('offers no local retry when no local model fits', () => {
            machineMemoryStore.set({ state: 'known', totalBytes: 1_000_000_000, gpuBudgetBytes: null });
            render(<LlmStatusBadge status={errorStatus} onLoad={vi.fn()} />);

            expect(screen.queryByRole('button', { name: 'Retry Model Download' })).not.toBeInTheDocument();
            expect(screen.getByText('No local model fits')).toHaveAttribute(
                'title',
                expect.stringContaining('no local model fits')
            );
        });

        it('keeps the hosted retry as it was', async () => {
            await act(async () => {
                await configureCloudProvider({
                    provider: 'openai-compatible',
                    model: 'local-hosted-model',
                    baseUrl: 'http://localhost:1234/v1',
                    authentication: 'none',
                    apiKey: '',
                });
            });
            aiBackendPreferenceStore.set('cloud');
            machineMemoryStore.set({ state: 'known', totalBytes: 8_000_000_000, gpuBudgetBytes: null });
            const onLoad = vi.fn();
            try {
                render(<LlmStatusBadge status={errorStatus} onLoad={onLoad} />);

                fireEvent.click(screen.getByRole('button', { name: 'AI Error — retry' }));

                expect(onLoad).toHaveBeenCalledWith();
            } finally {
                await act(async () => {
                    await removeCloudProvider();
                });
            }
        });

        it('describes the model that is loaded, not the one the picker would select', () => {
            machineMemoryStore.set({ state: 'known', totalBytes: 16_000_000_000, gpuBudgetBytes: null });
            render(
                <LlmStatusBadge
                    status={{ state: 'ready', backend: 'webllm', modelId: 'Qwen3-1.7B-q4f16_1-MLC' }}
                    onLoad={vi.fn()}
                />
            );

            fireEvent.click(screen.getByRole('button', { name: 'AI Ready' }));

            expect(screen.getByText('Light is loaded, ~2.7 GB')).toBeInTheDocument();
            expect(screen.getByRole('button', { name: /^Light/ })).toHaveAttribute('aria-pressed', 'true');
            expect(screen.getByRole('button', { name: /^Pro/ })).toHaveAttribute('aria-pressed', 'false');
        });
    });

    describe('when this machine cannot run the requested model', () => {
        const storageRefusal = {
            state: 'error' as const,
            message:
                'The Pro model needs 4.63 GB to download, but this browser has 1.20 GB of storage left. Free some space or pick a smaller model. Nothing was downloaded.',
            refusal: {
                reason: 'insufficient-storage' as const,
                modelId: 'Qwen3-8B-q4f16_1-MLC',
                requiredBytes: 4_630_000_000,
                availableBytes: 1_200_000_000,
            },
        };

        function renderRefused(status: Parameters<typeof LlmStatusBadge>[0]['status'], onLoad = vi.fn()): void {
            if (status.state === 'error' && status.refusal !== undefined) {
                engine.lastLoadedModelId = status.refusal.modelId;
            }
            capabilityStore.set({ phase: 'done', report: verifiedWebGpuReport });
            render(<LlmStatusBadge status={status} onLoad={onLoad} />);
        }

        it.each([
            {
                label: 'storage',
                status: storageRefusal,
                trigger: 'Not enough storage',
                sentence: /4\.63 GB.*1\.20 GB/,
                keyName: 'Retry',
            },
            {
                label: 'shader-f16',
                status: {
                    state: 'error' as const,
                    message:
                        'The Pro model cannot run here: this GPU or browser lacks the WebGPU shader-f16 feature it needs. Nothing was downloaded.',
                    refusal: { reason: 'shader-f16-unavailable' as const, modelId: 'Qwen3-8B-q4f16_1-MLC' },
                },
                trigger: 'Needs shader-f16',
                sentence: /lacks the WebGPU shader-f16 feature/,
                keyName: 'Download and load Pro',
            },
            {
                label: 'gpu memory',
                status: {
                    state: 'error' as const,
                    message:
                        'The Pro model did not fit in GPU memory: it needs ~10.3 GB of GPU memory. The download is kept; pick a smaller model or free GPU memory and try again.',
                    refusal: { reason: 'gpu-memory' as const, modelId: 'Qwen3-8B-q4f16_1-MLC' },
                },
                trigger: 'Not enough GPU memory',
                sentence: /needs ~10\.3 GB of GPU memory/,
                keyName: 'Retry',
            },
        ])('labels a $label refusal and explains it in full once opened', ({ status, trigger, sentence, keyName }) => {
            renderRefused(status);

            expect(screen.queryByRole('button', { name: 'Retry Model Download' })).not.toBeInTheDocument();
            fireEvent.click(screen.getByRole('button', { name: trigger }));

            expect(screen.getByRole('alert')).toHaveTextContent(sentence);
            expect(screen.getByRole('button', { name: keyName })).toBeInTheDocument();
        });

        it('offers the model rows and the download key beside the refusal, loading the chosen model', () => {
            const onLoad = vi.fn();
            renderRefused(storageRefusal, onLoad);

            fireEvent.click(screen.getByRole('button', { name: 'Not enough storage' }));
            fireEvent.click(screen.getByRole('button', { name: /^Light/ }));
            fireEvent.click(screen.getByRole('button', { name: /^Download and load Light/ }));

            expect(onLoad).toHaveBeenCalledWith('Qwen3-1.7B-q4f16_1-MLC');
        });

        it('labels the key Retry only while the refused model is the selected one', () => {
            const onLoad = vi.fn();
            renderRefused(storageRefusal, onLoad);
            fireEvent.click(screen.getByRole('button', { name: 'Not enough storage' }));
            expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
            expect(screen.queryByRole('button', { name: /^Download and load/ })).not.toBeInTheDocument();

            fireEvent.click(screen.getByRole('button', { name: /^Light/ }));
            expect(screen.getByRole('button', { name: 'Download and load Light' })).toBeInTheDocument();
            expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();

            fireEvent.click(screen.getByRole('button', { name: /^Pro/ }));
            fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

            expect(onLoad).toHaveBeenCalledExactlyOnceWith('Qwen3-8B-q4f16_1-MLC');
        });

        it('keeps a plain error as the retry button', () => {
            const onLoad = vi.fn();
            renderRefused({ state: 'error', message: 'network went away' }, onLoad);

            fireEvent.click(screen.getByRole('button', { name: 'Retry Model Download' }));

            // The picker's selection, not the engine's silent fallback, is what a retry loads.
            expect(onLoad).toHaveBeenCalledWith('Qwen3-4B-q4f16_1-MLC');
            expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        });
    });

    describe('while a turn is answering', () => {
        const PRO_MODEL_ID = 'Qwen3-8B-q4f16_1-MLC';
        const localAnswering = { state: 'generating' as const, backend: 'webllm' as const, modelId: PRO_MODEL_ID };
        const hostedAnswering = {
            state: 'generating' as const,
            backend: 'cloud' as const,
            provider: 'anthropic' as const,
            modelId: 'claude-hosted-model',
        };

        beforeEach(() => {
            capabilityStore.set({ phase: 'done', report: verifiedWebGpuReport });
            aiBackendPreferenceStore.set('auto');
            hostedLlmProviderStatusStore.set(null);
        });

        it('names the local model answering the turn', () => {
            render(<LlmStatusBadge status={localAnswering} onLoad={vi.fn()} />);

            expect(screen.getByRole('status')).toHaveTextContent('Answering with Browser · Pro');
        });

        it('names the hosted provider and model as the ready panel names them', () => {
            render(<LlmStatusBadge status={hostedAnswering} onLoad={vi.fn()} />);

            expect(screen.getByRole('status')).toHaveTextContent('Answering with Anthropic · claude-hosted-model');
        });

        it('follows a fall-through from the hosted provider to the local model', () => {
            const view = render(<LlmStatusBadge status={hostedAnswering} onLoad={vi.fn()} />);
            expect(screen.getByRole('status')).toHaveTextContent('Anthropic · claude-hosted-model');

            view.rerender(<LlmStatusBadge status={localAnswering} onLoad={vi.fn()} />);

            expect(screen.getByRole('status')).toHaveTextContent('Answering with Browser · Pro');
            expect(screen.queryByText(/Anthropic/)).not.toBeInTheDocument();
        });

        // Red when the badge names the preference or the configured hosted
        // provider instead of the backend of the generating status. This case
        // only feeds the badge a local attempt beside those distractors.
        it('names the backend of the generating status, never the preference or the configured hosted provider', () => {
            aiBackendPreferenceStore.set('auto');
            hostedLlmProviderStatusStore.set({
                provider: 'anthropic',
                model: 'claude-hosted-model',
                baseUrl: null,
                authentication: 'api-key',
                reasoningEffort: null,
                thinking: null,
            });

            render(<LlmStatusBadge status={localAnswering} onLoad={vi.fn()} />);

            expect(screen.getByRole('status')).toHaveTextContent('Answering with Browser · Pro');
            expect(screen.queryByText(/Anthropic|claude-hosted-model/)).not.toBeInTheDocument();
        });

        it('says nothing about answering while idle', () => {
            render(<LlmStatusBadge status={{ state: 'idle' }} onLoad={vi.fn()} />);

            expect(screen.getByRole('button', { name: 'Load AI' })).toBeInTheDocument();
            expect(screen.queryByText(/Answering/)).not.toBeInTheDocument();
            expect(screen.queryByRole('status')).not.toBeInTheDocument();
        });
    });
});
