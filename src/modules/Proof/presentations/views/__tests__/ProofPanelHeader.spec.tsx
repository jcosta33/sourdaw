import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_PATCH, type ProofPatch, cloneProofPatch } from '../../../models/ProofPatch';
import { getProofState, proofStore, updateProofMeters } from '../../../stores/proofStore';
import { PROOF_PRESETS } from '../../../useCases/proofPresets';
import { ProofPanelHeader } from '../ProofPanelHeader';
import {
    PROOF_MODULE_BYPASS_KEYS,
    PROOF_SECTIONS,
    type ProofPatchChange,
    type ProofSection,
} from '../proofPanelModel';

const sampleRateMock = vi.fn<() => number>(() => 48_000);
const updateDeviceParamMock = vi.fn();
const persistDevicePatchMock = vi.fn();
const executeUserAppActionMock = vi.fn();

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioSampleRate: () => sampleRateMock(),
    updateDeviceParam: (...args: unknown[]) => updateDeviceParamMock(...args),
}));

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    resolveEligibleDeviceWriteTarget: vi.fn((deviceId: string) => ({
        status: 'eligible' as const,
        trackId: 'track-1',
        deviceId,
    })),
}));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    persistDevicePatch: (...args: unknown[]) => persistDevicePatchMock(...args),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: (...args: unknown[]) => executeUserAppActionMock(...args),
}));

const DEVICE_ID = 'proof-header-test';
const TABS_ID = 'proof-header-tabs';
const PANEL_ID = 'proof-header-panel';

function getWarmPreset() {
    const preset = PROOF_PRESETS.find((entry) => entry.id === 'warm');
    if (!preset) {
        throw new Error('Expected Warm Master factory preset');
    }
    return preset;
}

type RenderHeaderOptions = {
    patch?: ProofPatch;
    section?: ProofSection;
    onSelectPreset?: (presetId: string) => void;
    onSelectSection?: (section: ProofSection) => void;
    onPatchChange?: ProofPatchChange;
};

function renderHeader({
    patch = cloneProofPatch(getWarmPreset().patch),
    section = 'Chain',
    onSelectPreset = vi.fn<(presetId: string) => void>(),
    onSelectSection = vi.fn<(section: ProofSection) => void>(),
    onPatchChange = vi.fn(),
}: RenderHeaderOptions = {}) {
    const utils = render(
        <ProofPanelHeader
            deviceId={DEVICE_ID}
            patch={patch}
            section={section}
            tabsId={TABS_ID}
            panelId={PANEL_ID}
            onSelectPreset={onSelectPreset}
            onSelectSection={onSelectSection}
            onPatchChange={onPatchChange}
        />
    );
    return { ...utils, onSelectPreset, onSelectSection, onPatchChange };
}

describe('ProofPanelHeader', () => {
    beforeEach(() => {
        sampleRateMock.mockReturnValue(48_000);
        proofStore.set({});
        vi.clearAllMocks();
    });

    afterEach(() => {
        proofStore.set({});
    });

    it('displays Warm Master, Custom · Warm Master, and Init in the preset slot', () => {
        const warm = getWarmPreset();
        const { rerender } = renderHeader({ patch: cloneProofPatch(warm.patch) });
        const presetGroup = screen.getByRole('group', { name: 'Preset' });

        expect(presetGroup).toHaveTextContent(/^Warm Master$/);

        rerender(
            <ProofPanelHeader
                deviceId={DEVICE_ID}
                patch={{ ...cloneProofPatch(warm.patch), presetId: undefined }}
                section="Chain"
                tabsId={TABS_ID}
                panelId={PANEL_ID}
                onSelectPreset={vi.fn()}
                onSelectSection={vi.fn()}
                onPatchChange={vi.fn()}
            />
        );
        expect(presetGroup).toHaveTextContent(/^Custom · Warm Master$/);

        rerender(
            <ProofPanelHeader
                deviceId={DEVICE_ID}
                patch={cloneProofPatch(DEFAULT_PATCH)}
                section="Chain"
                tabsId={TABS_ID}
                panelId={PANEL_ID}
                onSelectPreset={vi.fn()}
                onSelectSection={vi.fn()}
                onPatchChange={vi.fn()}
            />
        );
        expect(presetGroup).toHaveTextContent(/^Init$/);
    });

    it('steps presets backward and forward with wrap-around and handles Custom and Init patches', () => {
        const first = PROOF_PRESETS[0];
        const last = PROOF_PRESETS[PROOF_PRESETS.length - 1];
        const warm = getWarmPreset();
        if (!first || !last) {
            throw new Error('Expected factory presets');
        }

        const onSelectPreset = vi.fn<(presetId: string) => void>();
        const { rerender } = renderHeader({ patch: cloneProofPatch(first.patch), onSelectPreset });

        fireEvent.click(screen.getByRole('button', { name: 'Previous preset' }));
        expect(onSelectPreset).toHaveBeenLastCalledWith(last.id);

        rerender(
            <ProofPanelHeader
                deviceId={DEVICE_ID}
                patch={cloneProofPatch(last.patch)}
                section="Chain"
                tabsId={TABS_ID}
                panelId={PANEL_ID}
                onSelectPreset={onSelectPreset}
                onSelectSection={vi.fn()}
                onPatchChange={vi.fn()}
            />
        );
        fireEvent.click(screen.getByRole('button', { name: 'Next preset' }));
        expect(onSelectPreset).toHaveBeenLastCalledWith(first.id);

        rerender(
            <ProofPanelHeader
                deviceId={DEVICE_ID}
                patch={{ ...cloneProofPatch(warm.patch), presetId: undefined }}
                section="Chain"
                tabsId={TABS_ID}
                panelId={PANEL_ID}
                onSelectPreset={onSelectPreset}
                onSelectSection={vi.fn()}
                onPatchChange={vi.fn()}
            />
        );
        fireEvent.click(screen.getByRole('button', { name: 'Previous preset' }));
        expect(onSelectPreset).toHaveBeenLastCalledWith('podcast');
        fireEvent.click(screen.getByRole('button', { name: 'Next preset' }));
        expect(onSelectPreset).toHaveBeenLastCalledWith('clean');

        rerender(
            <ProofPanelHeader
                deviceId={DEVICE_ID}
                patch={cloneProofPatch(DEFAULT_PATCH)}
                section="Chain"
                tabsId={TABS_ID}
                panelId={PANEL_ID}
                onSelectPreset={onSelectPreset}
                onSelectSection={vi.fn()}
                onPatchChange={vi.fn()}
            />
        );
        fireEvent.click(screen.getByRole('button', { name: 'Next preset' }));
        expect(onSelectPreset).toHaveBeenLastCalledWith(first.id);
        fireEvent.click(screen.getByRole('button', { name: 'Previous preset' }));
        expect(onSelectPreset).toHaveBeenLastCalledWith(last.id);
    });

    it('opens the Presets menu, selects a preset, and re-applies the current preset when clicked again', () => {
        const { onSelectPreset } = renderHeader();

        fireEvent.click(screen.getByRole('button', { name: 'Presets' }));
        const menu = screen.getByRole('dialog', { name: 'Proof presets' });
        const warmButton = within(menu).getByRole('button', { name: 'Warm Master' });
        expect(warmButton).toHaveAttribute('aria-pressed', 'true');

        fireEvent.click(warmButton);
        expect(onSelectPreset).toHaveBeenNthCalledWith(1, 'warm');

        fireEvent.click(within(menu).getByRole('button', { name: 'Club / DJ' }));
        expect(onSelectPreset).toHaveBeenNthCalledWith(2, 'club');
    });

    it('toggles runtime-only A/B compare without persisting to project truth', () => {
        renderHeader();
        const compare = screen.getByRole('radiogroup', { name: 'A/B compare' });
        const dry = within(compare).getByRole('radio', { name: 'A dry' });
        const wet = within(compare).getByRole('radio', { name: 'B wet' });

        expect(dry).toHaveAttribute('aria-checked', 'false');
        expect(wet).toHaveAttribute('aria-checked', 'true');

        fireEvent.click(dry);
        expect(dry).toHaveAttribute('aria-checked', 'true');
        expect(wet).toHaveAttribute('aria-checked', 'false');
        expect(getProofState(DEVICE_ID).abBypass).toBe(true);
        expect(updateDeviceParamMock).toHaveBeenCalledWith('track-1', DEVICE_ID, 'ab_bypass', 1);

        fireEvent.click(wet);
        expect(dry).toHaveAttribute('aria-checked', 'false');
        expect(wet).toHaveAttribute('aria-checked', 'true');
        expect(getProofState(DEVICE_ID).abBypass).toBe(false);
        expect(updateDeviceParamMock).toHaveBeenCalledWith('track-1', DEVICE_ID, 'ab_bypass', 0);
        expect(persistDevicePatchMock).not.toHaveBeenCalled();
        expect(executeUserAppActionMock).not.toHaveBeenCalled();
    });

    it('renders the 7 tabs with ARIA selection and arrow/Home/End keyboard navigation', () => {
        const { onSelectSection } = renderHeader({ section: 'Chain' });
        const tablist = screen.getByRole('tablist', { name: 'Proof editor sections' });
        const tabs = within(tablist).getAllByRole('tab');
        const [chainTab, eqTab, dynamicsTab, , , , meteringTab] = tabs;
        if (!chainTab || !eqTab || !dynamicsTab || !meteringTab) {
            throw new Error('Expected 7 Proof section tabs');
        }

        expect(tabs.map((tab) => tab.textContent)).toEqual([...PROOF_SECTIONS]);
        expect(chainTab).toHaveAttribute('aria-selected', 'true');
        expect(chainTab).toHaveAttribute('aria-controls', PANEL_ID);
        for (const tab of tabs.slice(1)) {
            expect(tab).toHaveAttribute('aria-selected', 'false');
        }

        chainTab.focus();
        fireEvent.keyDown(chainTab, { key: 'ArrowRight' });
        expect(eqTab).toHaveFocus();
        fireEvent.keyDown(eqTab, { key: 'End' });
        expect(meteringTab).toHaveFocus();
        fireEvent.keyDown(meteringTab, { key: 'ArrowRight' });
        expect(chainTab).toHaveFocus();
        fireEvent.keyDown(chainTab, { key: 'ArrowLeft' });
        expect(meteringTab).toHaveFocus();
        fireEvent.keyDown(meteringTab, { key: 'Home' });
        expect(chainTab).toHaveFocus();
        expect(onSelectSection).not.toHaveBeenCalled();

        fireEvent.click(dynamicsTab);
        expect(onSelectSection).toHaveBeenCalledWith('Dynamics');
    });

    it('formats the latency readout at 240 samples and 0 samples', () => {
        act(() => {
            updateProofMeters(DEVICE_ID, { ...getProofState(DEVICE_ID), latency: 240 });
        });
        renderHeader();
        expect(screen.getByText('240 samples, 5.0 ms')).toBeInTheDocument();

        act(() => {
            updateProofMeters(DEVICE_ID, { ...getProofState(DEVICE_ID), latency: 0 });
        });
        expect(screen.getByText('0 samples, 0.0 ms')).toBeInTheDocument();
    });

    it.each(['EQ', 'Dynamics', 'Imager', 'Exciter', 'Limiter'] as const)(
        'renders and toggles the %s module switch in the tab row',
        (section) => {
            const bypassKey = PROOF_MODULE_BYPASS_KEYS[section];
            const patch = { ...cloneProofPatch(DEFAULT_PATCH), [bypassKey]: false };
            const onPatchChange = vi.fn();
            const { rerender } = renderHeader({ patch, section, onPatchChange });

            const toggle = screen.getByRole('button', { name: `${section} module` });
            expect(toggle).toHaveAttribute('aria-pressed', 'true');
            expect(toggle).toHaveTextContent(section);

            fireEvent.click(toggle);
            expect(onPatchChange).toHaveBeenCalledWith({ key: bypassKey, value: true });

            rerender(
                <ProofPanelHeader
                    deviceId={DEVICE_ID}
                    patch={{ ...patch, [bypassKey]: true }}
                    section={section}
                    tabsId={TABS_ID}
                    panelId={PANEL_ID}
                    onSelectPreset={vi.fn()}
                    onSelectSection={vi.fn()}
                    onPatchChange={onPatchChange}
                />
            );
            expect(screen.getByRole('button', { name: `${section} module` })).toHaveAttribute('aria-pressed', 'false');
        }
    );

    it.each(['Chain', 'Metering'] as const)('omits the module switch on %s', (section) => {
        renderHeader({ section });
        expect(screen.queryByRole('button', { name: /module$/ })).not.toBeInTheDocument();
    });
});
