import { type ReactElement } from 'react';

import { DawTabStrip } from '#/components/daw/DawTabStrip';
import { DevicePanelHeaderSlots } from '#/components/daw/DevicePanelHeader';
import { DevicePresetMenu } from '#/components/daw/DevicePresetMenu';
import { DevicePresetSlot } from '#/components/daw/DevicePresetSlot';
import { Button } from '#/components/ui/button';

import {
    getSteppedGrandBoulePresetId,
    grandBoulePresetDisplayName,
    type GrandBoulePresetEntry,
} from '../helpers/grandBoulePresetDisplay';

import { EDITOR_SECTIONS, type EditorSection } from './grandBoulePanelModel';

type GrandBoulePanelHeaderProps = {
    presets: readonly GrandBoulePresetEntry[];
    matchingPresetId: string | null;
    engineReady: boolean;
    activeTab: EditorSection;
    tabsId: string;
    panelId: string;
    onSelectPreset: (presetId: string) => void;
    onPanic: () => void;
    onSelectTab: (tab: EditorSection) => void;
};

export const GrandBoulePanelHeader = ({
    presets,
    matchingPresetId,
    engineReady,
    activeTab,
    tabsId,
    panelId,
    onSelectPreset,
    onPanic,
    onSelectTab,
}: GrandBoulePanelHeaderProps): ReactElement => {
    const presetName = grandBoulePresetDisplayName(presets, matchingPresetId);
    const presetGroups = [{ category: 'Factory', presets }];
    const stepPreset = (offset: -1 | 1): void => {
        const nextId = getSteppedGrandBoulePresetId(presets, matchingPresetId, offset);
        if (nextId !== undefined) {
            onSelectPreset(nextId);
        }
    };

    return (
        <DevicePanelHeaderSlots
            preset={
                <>
                    <div role="group" aria-label="Preset" className="flex">
                        <DevicePresetSlot
                            name={presetName}
                            previousLabel="Previous preset"
                            nextLabel="Next preset"
                            onPrevious={() => stepPreset(-1)}
                            onNext={() => stepPreset(1)}
                        />
                    </div>
                    <DevicePresetMenu
                        deviceName="Grand Boule"
                        groups={presetGroups}
                        currentName={presetName}
                        onChoose={onSelectPreset}
                    />
                </>
            }
            actions={
                <>
                    <span className="whitespace-nowrap text-[11px] leading-[14px] text-text-tertiary">
                        {engineReady ? 'Engine ready' : 'Engine idle'}
                    </span>
                    <Button type="button" size="panel" onClick={onPanic}>
                        Panic
                    </Button>
                    <DawTabStrip
                        size="title"
                        label="Grand Boule sections"
                        idPrefix={tabsId}
                        items={EDITOR_SECTIONS}
                        activeId={activeTab}
                        onChange={onSelectTab}
                        panelId={panelId}
                        className="ml-1.5 shrink-0"
                        tabClassName="px-[11px]"
                    />
                </>
            }
        />
    );
};
