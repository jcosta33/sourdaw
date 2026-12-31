import { type ReactElement } from 'react';

import { DawTabStrip } from '#/components/daw/DawTabStrip';
import { DevicePanelHeaderSlots } from '#/components/daw/DevicePanelHeader';
import { DevicePresetMenu } from '#/components/daw/DevicePresetMenu';
import { DevicePresetSlot } from '#/components/daw/DevicePresetSlot';

import { matchProofChamberSpace } from '../../models/matchProofChamberSpace';

import { CHAMBER_VIEWS, SPACES } from './proofChamberPanelModel';
import { type ProofChamberPanelModel } from './useProofChamberPanel';

type HeaderProps = { panel: ProofChamberPanelModel };

const PRESET_GROUPS = [{ category: 'spaces', presets: SPACES.map(({ id, label }) => ({ id, name: label })) }];

const ProofChamberPresetChooser = ({ panel }: HeaderProps): ReactElement => {
    const matchedSpace = matchProofChamberSpace(panel.params);
    const presetName = SPACES.find((space) => space.id === matchedSpace)?.label ?? 'Custom';

    const stepSpace = (direction: 1 | -1): void => {
        const fromSpace = matchedSpace ?? panel.params.space;
        const fromIndex = SPACES.findIndex((space) => space.id === fromSpace);
        const next = SPACES[(fromIndex + direction + SPACES.length) % SPACES.length];
        if (next) {
            void panel.selectSpace(next.id);
        }
    };

    const chooseSpace = (id: string): void => {
        const chosen = SPACES.find((space) => space.id === id);
        if (chosen) {
            void panel.selectSpace(chosen.id);
        }
    };

    return (
        <>
            {/* The slot takes no label of its own, so the group around its name and step keys does. */}
            <div role="group" aria-label="Preset" className="flex">
                <DevicePresetSlot
                    name={presetName}
                    previousLabel="Previous preset"
                    nextLabel="Next preset"
                    onPrevious={() => stepSpace(-1)}
                    onNext={() => stepSpace(1)}
                />
            </div>
            <DevicePresetMenu
                deviceName="Dutch Oven"
                groups={PRESET_GROUPS}
                currentName={presetName}
                onChoose={chooseSpace}
            />
        </>
    );
};

/** Dutch Oven's share of its window's title row: the preset and the two views. */
export const ProofChamberPanelHeader = ({ panel }: HeaderProps): ReactElement => (
    <DevicePanelHeaderSlots
        preset={<ProofChamberPresetChooser panel={panel} />}
        actions={
            <DawTabStrip
                label="Dutch Oven sections"
                idPrefix={panel.viewTabsId}
                items={CHAMBER_VIEWS}
                activeId={panel.view}
                onChange={panel.setView}
                panelId={panel.viewPanelId}
                className="ml-2.5 shrink-0"
                size="title"
            />
        }
    />
);
