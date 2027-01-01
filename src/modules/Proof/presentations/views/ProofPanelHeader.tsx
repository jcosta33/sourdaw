import { type ReactElement } from 'react';

import { DawSegmentGroup } from '#/components/daw/DawSegmentGroup';
import { DawTabStrip } from '#/components/daw/DawTabStrip';
import { DevicePanelHeaderSlots } from '#/components/daw/DevicePanelHeader';
import { DevicePresetMenu } from '#/components/daw/DevicePresetMenu';
import { DevicePresetSlot } from '#/components/daw/DevicePresetSlot';
import { Button } from '#/components/ui/button';
import { getAudioSampleRate } from '#/modules/AudioEngine/useCases';

import { type ProofPatch } from '../../models/ProofPatch';
import { setProofAbBypass } from '../../stores/proofStore';
import { setProofAbCompare } from '../../useCases/proofParamBridge/setProofAbCompare';
import { PROOF_PRESET_GROUPS } from '../../useCases/proofPresets';
import { getSteppedProofPresetId, proofPresetDisplayName } from '../helpers/proofPresetDisplay';
import { useProofMeter } from '../hooks/useProofMeter';

import { PROOF_MODULE_BYPASS_KEYS, PROOF_SECTIONS, type ProofPatchChange, type ProofSection } from './proofPanelModel';

type ProofBypassKey = (typeof PROOF_MODULE_BYPASS_KEYS)[keyof typeof PROOF_MODULE_BYPASS_KEYS];

const AB_COMPARE_OPTIONS = [
    { value: 'dry', label: 'A dry' },
    { value: 'wet', label: 'B wet' },
] as const;

type AbCompareValue = (typeof AB_COMPARE_OPTIONS)[number]['value'];

const PROOF_TAB_ITEMS = PROOF_SECTIONS.map((name) => ({ id: name, label: name }));

const TAB_ROW_CLASS_NAME = [
    'flex min-h-[36px] min-w-0 items-center justify-between gap-4',
    'border-b border-shadow-edge px-[var(--device-window-inset,16px)]',
    'shadow-[0_1px_0_var(--color-edge-sheet)]',
].join(' ');

function getProofModuleBypassKey(section: ProofSection): ProofBypassKey | undefined {
    switch (section) {
        case 'EQ':
        case 'Dynamics':
        case 'Imager':
        case 'Exciter':
        case 'Limiter':
            return PROOF_MODULE_BYPASS_KEYS[section];
        case 'Chain':
        case 'Metering':
            return undefined;
    }
}

const ProofAbCompareSegment = ({ deviceId }: { deviceId: string }): ReactElement => {
    const abBypass = useProofMeter(deviceId, (state) => state.abBypass);
    const value: AbCompareValue = abBypass ? 'dry' : 'wet';

    return (
        <DawSegmentGroup
            label="A/B compare"
            fit="content"
            options={AB_COMPARE_OPTIONS}
            value={value}
            onChange={(nextValue) => {
                const nextBypass = nextValue === 'dry';
                setProofAbCompare(deviceId, nextBypass);
                setProofAbBypass({ deviceId, abBypass: nextBypass });
            }}
        />
    );
};

const ProofLatencyTabReadout = ({ deviceId }: { deviceId: string }): ReactElement => {
    const latency = useProofMeter(deviceId, (state) => state.latency);
    const latencyMs = ((latency / getAudioSampleRate()) * 1000).toFixed(1);

    return (
        <span className="flex shrink-0 items-center gap-[7px] text-[11px] tabular-nums text-text-tertiary">
            Latency
            <span className="font-medium text-text-primary">
                {latency} samples, {latencyMs} ms
            </span>
        </span>
    );
};

type ProofPanelHeaderProps = {
    deviceId: string;
    patch: ProofPatch;
    section: ProofSection;
    tabsId: string;
    panelId: string;
    onSelectPreset: (presetId: string) => void;
    onSelectSection: (section: ProofSection) => void;
    onPatchChange: ProofPatchChange;
};

/** Proof's share of its device window: preset slot & menu, A/B compare, 7-tab strip, latency, and module toggle. */
export const ProofPanelHeader = ({
    deviceId,
    patch,
    section,
    tabsId,
    panelId,
    onSelectPreset,
    onSelectSection,
    onPatchChange,
}: ProofPanelHeaderProps): ReactElement => {
    const presetName = proofPresetDisplayName(patch);
    const bypassKey = getProofModuleBypassKey(section);
    const bypassed = bypassKey ? patch[bypassKey] : false;

    return (
        <DevicePanelHeaderSlots
            preset={
                <>
                    <div role="group" aria-label="Preset" className="flex">
                        <DevicePresetSlot
                            name={presetName}
                            previousLabel="Previous preset"
                            nextLabel="Next preset"
                            onPrevious={() => onSelectPreset(getSteppedProofPresetId(patch, -1))}
                            onNext={() => onSelectPreset(getSteppedProofPresetId(patch, 1))}
                        />
                    </div>
                    <DevicePresetMenu
                        deviceName="Proof"
                        groups={PROOF_PRESET_GROUPS}
                        currentName={presetName}
                        onChoose={onSelectPreset}
                    />
                </>
            }
            actions={<ProofAbCompareSegment deviceId={deviceId} />}
            tabs={
                <div className={TAB_ROW_CLASS_NAME}>
                    <DawTabStrip
                        size="panel"
                        label="Proof editor sections"
                        idPrefix={tabsId}
                        items={PROOF_TAB_ITEMS}
                        activeId={section}
                        onChange={onSelectSection}
                        panelId={panelId}
                        className="min-w-0 flex-1 [&>div]:border-b-0 [&>div]:shadow-none"
                        scrollerClassName="px-0"
                    />
                    <div className="flex shrink-0 items-center">
                        <ProofLatencyTabReadout deviceId={deviceId} />
                        {bypassKey ? (
                            <Button
                                type="button"
                                size="panel-sm"
                                className="ml-4 h-[26px]"
                                aria-pressed={!bypassed}
                                aria-label={`${section} module`}
                                onClick={() => onPatchChange({ key: bypassKey, value: !bypassed })}
                            >
                                {section}
                            </Button>
                        ) : null}
                    </div>
                </div>
            }
        />
    );
};
