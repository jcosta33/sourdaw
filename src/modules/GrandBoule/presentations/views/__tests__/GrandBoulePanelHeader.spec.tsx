import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { listGrandBoulePresets } from '../../../useCases/listGrandBoulePresets';
import { GrandBoulePanelHeader } from '../GrandBoulePanelHeader';
import { type EditorSection } from '../grandBoulePanelModel';

const PRESETS = listGrandBoulePresets();
const TABS_ID = 'grand-boule-header-tabs';
const PANEL_ID = 'grand-boule-header-panel';

type RenderHeaderOptions = {
    matchingPresetId?: string | null;
    engineReady?: boolean;
    activeTab?: EditorSection;
    onSelectPreset?: (presetId: string) => void;
    onPanic?: () => void;
    onSelectTab?: (tab: EditorSection) => void;
};

function renderHeader({
    matchingPresetId = 'grand-boule-classic',
    engineReady = false,
    activeTab = 'piano',
    onSelectPreset = vi.fn<(presetId: string) => void>(),
    onPanic = vi.fn(),
    onSelectTab = vi.fn<(tab: EditorSection) => void>(),
}: RenderHeaderOptions = {}) {
    const utils = render(
        <GrandBoulePanelHeader
            presets={PRESETS}
            matchingPresetId={matchingPresetId}
            engineReady={engineReady}
            activeTab={activeTab}
            tabsId={TABS_ID}
            panelId={PANEL_ID}
            onSelectPreset={onSelectPreset}
            onPanic={onPanic}
            onSelectTab={onSelectTab}
        />
    );
    return { ...utils, onSelectPreset, onPanic, onSelectTab };
}

describe('GrandBoulePanelHeader', () => {
    it('displays matching preset names and Custom in the preset slot', () => {
        const { rerender } = renderHeader({ matchingPresetId: 'grand-boule-classic' });
        const presetGroup = screen.getByRole('group', { name: 'Preset' });

        expect(presetGroup).toHaveTextContent(/^Classic Miche$/);

        rerender(
            <GrandBoulePanelHeader
                presets={PRESETS}
                matchingPresetId="grand-boule-warm"
                engineReady={false}
                activeTab="piano"
                tabsId={TABS_ID}
                panelId={PANEL_ID}
                onSelectPreset={vi.fn()}
                onPanic={vi.fn()}
                onSelectTab={vi.fn()}
            />
        );
        expect(presetGroup).toHaveTextContent(/^Warm Crumb$/);

        rerender(
            <GrandBoulePanelHeader
                presets={PRESETS}
                matchingPresetId="grand-boule-bright"
                engineReady={false}
                activeTab="piano"
                tabsId={TABS_ID}
                panelId={PANEL_ID}
                onSelectPreset={vi.fn()}
                onPanic={vi.fn()}
                onSelectTab={vi.fn()}
            />
        );
        expect(presetGroup).toHaveTextContent(/^Bright Crust$/);

        rerender(
            <GrandBoulePanelHeader
                presets={PRESETS}
                matchingPresetId={null}
                engineReady={false}
                activeTab="piano"
                tabsId={TABS_ID}
                panelId={PANEL_ID}
                onSelectPreset={vi.fn()}
                onPanic={vi.fn()}
                onSelectTab={vi.fn()}
            />
        );
        expect(presetGroup).toHaveTextContent(/^Custom$/);
    });

    it('steps presets forward and backward with wrap-around and from Custom', () => {
        const first = PRESETS[0];
        const last = PRESETS[PRESETS.length - 1];
        if (!first || !last) {
            throw new Error('Expected factory presets');
        }

        const onSelectPreset = vi.fn<(presetId: string) => void>();
        const { rerender } = renderHeader({ matchingPresetId: first.id, onSelectPreset });

        fireEvent.click(screen.getByRole('button', { name: 'Previous preset' }));
        expect(onSelectPreset).toHaveBeenLastCalledWith(last.id);

        fireEvent.click(screen.getByRole('button', { name: 'Next preset' }));
        expect(onSelectPreset).toHaveBeenLastCalledWith('grand-boule-warm');

        rerender(
            <GrandBoulePanelHeader
                presets={PRESETS}
                matchingPresetId={last.id}
                engineReady={false}
                activeTab="piano"
                tabsId={TABS_ID}
                panelId={PANEL_ID}
                onSelectPreset={onSelectPreset}
                onPanic={vi.fn()}
                onSelectTab={vi.fn()}
            />
        );
        fireEvent.click(screen.getByRole('button', { name: 'Next preset' }));
        expect(onSelectPreset).toHaveBeenLastCalledWith(first.id);

        rerender(
            <GrandBoulePanelHeader
                presets={PRESETS}
                matchingPresetId={null}
                engineReady={false}
                activeTab="piano"
                tabsId={TABS_ID}
                panelId={PANEL_ID}
                onSelectPreset={onSelectPreset}
                onPanic={vi.fn()}
                onSelectTab={vi.fn()}
            />
        );
        fireEvent.click(screen.getByRole('button', { name: 'Next preset' }));
        expect(onSelectPreset).toHaveBeenLastCalledWith(first.id);
        fireEvent.click(screen.getByRole('button', { name: 'Previous preset' }));
        expect(onSelectPreset).toHaveBeenLastCalledWith(last.id);
    });

    it('opens the Presets popover listing all presets and selects one', () => {
        const { onSelectPreset } = renderHeader({ matchingPresetId: 'grand-boule-classic' });

        fireEvent.click(screen.getByRole('button', { name: 'Presets' }));
        const menu = screen.getByRole('dialog', { name: 'Grand Boule presets' });
        const classicButton = within(menu).getByRole('button', { name: 'Classic Miche' });
        const warmButton = within(menu).getByRole('button', { name: 'Warm Crumb' });
        const brightButton = within(menu).getByRole('button', { name: 'Bright Crust' });

        expect(classicButton).toHaveAttribute('aria-pressed', 'true');
        expect(warmButton).toHaveAttribute('aria-pressed', 'false');
        expect(brightButton).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(warmButton);
        expect(onSelectPreset).toHaveBeenCalledExactlyOnceWith('grand-boule-warm');
    });

    it('displays Engine idle and Engine ready readouts', () => {
        const { rerender } = renderHeader({ engineReady: false });
        expect(screen.getByText('Engine idle')).toBeInTheDocument();

        rerender(
            <GrandBoulePanelHeader
                presets={PRESETS}
                matchingPresetId="grand-boule-classic"
                engineReady={true}
                activeTab="piano"
                tabsId={TABS_ID}
                panelId={PANEL_ID}
                onSelectPreset={vi.fn()}
                onPanic={vi.fn()}
                onSelectTab={vi.fn()}
            />
        );
        expect(screen.getByText('Engine ready')).toBeInTheDocument();
    });

    it('calls onPanic when Panic is clicked', () => {
        const { onPanic } = renderHeader();
        fireEvent.click(screen.getByRole('button', { name: 'Panic' }));
        expect(onPanic).toHaveBeenCalledOnce();
    });

    it('renders the 3-tab strip with ARIA selection, click switching, and keyboard navigation', () => {
        const { onSelectTab } = renderHeader({ activeTab: 'piano' });
        const tablist = screen.getByRole('tablist', { name: 'Grand Boule sections' });
        const tabs = within(tablist).getAllByRole('tab');
        const [pianoTab, controllerTab, perNoteTab] = tabs;
        if (!pianoTab || !controllerTab || !perNoteTab) {
            throw new Error('Expected 3 Grand Boule section tabs');
        }

        expect(tabs.map((tab) => tab.textContent)).toEqual(['Piano', 'Controller', 'Per note']);
        expect(pianoTab).toHaveAttribute('aria-selected', 'true');
        expect(pianoTab).toHaveAttribute('aria-controls', PANEL_ID);
        expect(controllerTab).toHaveAttribute('aria-selected', 'false');
        expect(perNoteTab).toHaveAttribute('aria-selected', 'false');

        pianoTab.focus();
        fireEvent.keyDown(pianoTab, { key: 'ArrowRight' });
        expect(controllerTab).toHaveFocus();
        fireEvent.keyDown(controllerTab, { key: 'ArrowRight' });
        expect(perNoteTab).toHaveFocus();
        fireEvent.keyDown(perNoteTab, { key: 'ArrowRight' });
        expect(pianoTab).toHaveFocus();
        fireEvent.keyDown(pianoTab, { key: 'ArrowLeft' });
        expect(perNoteTab).toHaveFocus();
        fireEvent.keyDown(perNoteTab, { key: 'Home' });
        expect(pianoTab).toHaveFocus();
        fireEvent.keyDown(pianoTab, { key: 'End' });
        expect(perNoteTab).toHaveFocus();
        expect(onSelectTab).not.toHaveBeenCalled();

        fireEvent.click(controllerTab);
        expect(onSelectTab).toHaveBeenNthCalledWith(1, 'controller');

        fireEvent.click(perNoteTab, { detail: 0 });
        expect(onSelectTab).toHaveBeenNthCalledWith(2, 'per-note');
    });
});
