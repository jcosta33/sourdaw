import { type ReactElement } from 'react';

import { DawTabStrip } from '#/components/daw/DawTabStrip';
import { DevicePanelHeaderSlots } from '#/components/daw/DevicePanelHeader';
import { DevicePresetSlot } from '#/components/daw/DevicePresetSlot';
import { Button } from '#/components/ui/button';

import { CRUST_PARAM_IDS } from '../../models/CrustParamIds';
import { type CrustPatch } from '../../models/CrustPatch';
import { stepCrustFactoryPreset } from '../../useCases/stepCrustFactoryPreset';
import { CrustTargetMenu } from '../components/CrustTargetMenu';
import { crustPresetDisplayName } from '../helpers/crustPresetDisplayName';
import { type StreamingPreset } from '../helpers/crustStreamingTargets';

import { CrustPresetMenu } from './CrustPresetMenu';

export type CrustView = 'limiter' | 'routing';

const VIEW_TABS: readonly { id: CrustView; label: string }[] = [
    { id: 'limiter', label: 'Limiter' },
    { id: 'routing', label: 'Routing' },
];

type Setter = (key: 'deltaListen' | 'unityGain', value: boolean) => void;

type CrustPanelHeaderProps = {
    deviceId: string;
    patch: CrustPatch;
    setParam: Setter;
    onSelectTarget: (preset: StreamingPreset) => void;
    view: CrustView;
    onSelectView: (view: CrustView) => void;
    tabsId: string;
    panelId: string;
};

const CrustPresetChooser = ({ deviceId, patch }: { deviceId: string; patch: CrustPatch }): ReactElement => {
    const presetName = crustPresetDisplayName(patch);

    return (
        <>
            {/* The slot takes no label of its own, so the group around its name and step keys does. */}
            <div role="group" aria-label="Preset" className="flex">
                <DevicePresetSlot
                    name={presetName}
                    previousLabel="Previous preset"
                    nextLabel="Next preset"
                    onPrevious={() => {
                        void stepCrustFactoryPreset(deviceId, -1);
                    }}
                    onNext={() => {
                        void stepCrustFactoryPreset(deviceId, 1);
                    }}
                />
            </div>
            {/* Room before Target, kept after the key so a wrapped Target starts on the slot's left edge. */}
            <div className="mr-3.5 flex">
                <CrustPresetMenu deviceId={deviceId} presetName={presetName} />
            </div>
        </>
    );
};

/** Crust's share of its window's title row: preset and target, the listening keys and the two views. */
export const CrustPanelHeader = ({
    deviceId,
    patch,
    setParam,
    onSelectTarget,
    view,
    onSelectView,
    tabsId,
    panelId,
}: CrustPanelHeaderProps): ReactElement => (
    <DevicePanelHeaderSlots
        preset={
            <>
                <CrustPresetChooser deviceId={deviceId} patch={patch} />
                <CrustTargetMenu selected={patch.streamingPreset} onSelect={onSelectTarget} />
            </>
        }
        actions={
            <>
                <Button
                    type="button"
                    size="panel"
                    aria-pressed={patch.deltaListen}
                    onClick={() => setParam(CRUST_PARAM_IDS.deltaListen, !patch.deltaListen)}
                >
                    Delta
                </Button>
                <Button
                    type="button"
                    size="panel"
                    aria-pressed={patch.unityGain}
                    onClick={() => setParam(CRUST_PARAM_IDS.unityGain, !patch.unityGain)}
                >
                    A=B
                </Button>
                <DawTabStrip
                    label="Crust sections"
                    idPrefix={tabsId}
                    items={VIEW_TABS}
                    activeId={view}
                    onChange={onSelectView}
                    panelId={panelId}
                    className="ml-2.5 shrink-0"
                    // The row's keys are 28px tall, so the tabs match them and the row does not grow.
                    tabClassName="my-0 h-7 px-3 text-[12.5px]"
                />
            </>
        }
    />
);
