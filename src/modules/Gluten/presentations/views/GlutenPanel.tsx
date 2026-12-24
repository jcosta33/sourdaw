import { type ReactElement, useEffect, useId, useRef, useState } from 'react';

import { DevicePanelHeaderSlots } from '#/components/daw/DevicePanelHeader';
import { DevicePresetSlot } from '#/components/daw/DevicePresetSlot';
import { DawTabStrip, getDawTabId } from '#/components/daw/DawTabStrip';
import { Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { useStore } from '#/infra/store/useStore';
import { trackStore } from '#/modules/Arrangement/stores';
import { cn } from '#/utils/Styles/cn';

import { GLUTEN_PARAM_IDS } from '../../models/GlutenParamIds';
import { glutenStore, getGlutenState, type GlutenState } from '../../stores/glutenStore';
import { hydrateGlutenPatchFromProject } from '../../useCases/glutenParamBridge/hydrateGlutenPatchFromProject';
import { setGlutenParamWithAudio } from '../../useCases/glutenParamBridge/setGlutenParamWithAudio';
import { hydrateGlutenDisclosureFromProject } from '../../useCases/hydrateGlutenDisclosureFromProject';
import { stepGlutenFactoryPreset } from '../../useCases/stepGlutenFactoryPreset';
import { GlutenLevelHistory } from '../components/GlutenLevelHistory';
import { GlutenReductionMeter } from '../components/GlutenMeterReadouts';

import { GlutenAdvancedStrip } from './GlutenAdvancedStrip';
import { GlutenCurveColumn } from './GlutenCurveColumn';
import { GlutenDetectorStrip } from './GlutenDetectorStrip';
import { GlutenKnobRow } from './GlutenKnobRow';
import { GlutenPresetMenu } from './GlutenPresetMenu';
import { GlutenReadoutStrip } from './GlutenReadoutStrip';
import { GlutenRoutingStrip } from './GlutenRoutingStrip';
import { GlutenSidechainStrip } from './GlutenSidechainStrip';
import { GlutenTypeRow } from './GlutenTypeRow';

const SECTIONS = ['Dynamics', 'Detector', 'Sidechain', 'Routing', 'Advanced'] as const;
type GlutenSection = (typeof SECTIONS)[number];

/** Brings the chosen section back into the workspace's view. Dynamics keeps the overview above it in view too. */
function revealSection(workspace: HTMLElement | null, task: HTMLElement | null, section: GlutenSection): void {
    if (!workspace) {
        return;
    }
    if (section === 'Dynamics') {
        workspace.scrollTop = 0;
        return;
    }
    if (!task) {
        return;
    }
    const viewport = workspace.getBoundingClientRect();
    const sectionTop = task.getBoundingClientRect().top;
    // The workspace sets this scroll padding only while the readings stick over its foot, as far as they reach.
    const padding = Number.parseFloat(getComputedStyle(workspace).getPropertyValue('scroll-padding-bottom'));
    const covered = Number.isNaN(padding) ? 0 : padding;
    if (sectionTop < viewport.top || sectionTop > viewport.bottom - covered - 48) {
        workspace.scrollTop += sectionTop - viewport.top;
    }
}

// Advanced can leave the history too little room beside the curve, so there its place measures what is left
// and drops it under 108px rather than making the window scroll.
const DROPPED_HISTORY_CLASS_NAME =
    '@[46rem]/panel:min-h-0 @[46rem]/panel:[container:gluten-history/size] @[46rem]/panel:*:[@container_gluten-history_(height<108px)]:hidden';

const defaultGlutenInstances: Record<string, GlutenState> = {};
const defaultTrackState = { tracks: [], selectedTrackId: null, ghostClips: [] };

export const GlutenPanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    const allInstances = useStore(glutenStore, defaultGlutenInstances);
    const trackState = useStore(trackStore, defaultTrackState);
    const hasSessionState = allInstances[deviceId] !== undefined;
    const state: GlutenState = allInstances[deviceId] ?? getGlutenState(deviceId);
    const [section, setSection] = useState<GlutenSection>('Dynamics');
    const tabIdPrefix = useId();
    const panelId = useId();
    const workspaceRef = useRef<HTMLElement>(null);
    const tabPanelRef = useRef<HTMLDivElement>(null);

    const projectDevice = trackState.tracks.flatMap((track) => track.devices).find((device) => device.id === deviceId);
    const projectParameterValues = projectDevice?.parameterValues;
    const projectDeviceState = projectDevice?.deviceState;

    useEffect(() => {
        hydrateGlutenPatchFromProject(deviceId);
    }, [deviceId, projectParameterValues]);

    // A project restore can clear the session instance without changing absent metadata.
    useEffect(() => {
        hydrateGlutenDisclosureFromProject(deviceId);
    }, [deviceId, projectDeviceState, hasSessionState]);

    const { patch } = state;

    // Revealed after the chosen section has rendered, so its place in the workspace is the new one.
    useEffect(() => {
        revealSection(workspaceRef.current, tabPanelRef.current, section);
    }, [section]);

    function selectSection(next: GlutenSection): void {
        if (next === section) {
            revealSection(workspaceRef.current, tabPanelRef.current, section);
        }
        setSection(next);
    }

    let sectionContent: ReactElement | null;
    switch (section) {
        case 'Dynamics':
            sectionContent = null;
            break;
        case 'Detector':
            sectionContent = <GlutenDetectorStrip deviceId={deviceId} patch={patch} />;
            break;
        case 'Sidechain':
            sectionContent = <GlutenSidechainStrip deviceId={deviceId} patch={patch} />;
            break;
        case 'Routing':
            sectionContent = <GlutenRoutingStrip deviceId={deviceId} patch={patch} />;
            break;
        case 'Advanced':
            sectionContent = <GlutenAdvancedStrip deviceId={deviceId} patch={patch} />;
            break;
        default: {
            const unhandledSection: never = section;
            throw new Error(`Unknown Gluten section: ${String(unhandledSection)}`);
        }
    }

    return (
        <div className="@container/panel flex h-full min-h-0 min-w-0 flex-col">
            <DevicePanelHeaderSlots
                preset={
                    <>
                        {/* The slot takes no label of its own, so the group around its name and step keys does. */}
                        <div role="group" aria-label="Preset" className="flex">
                            <DevicePresetSlot
                                name={patch.name}
                                previousLabel="Previous preset"
                                nextLabel="Next preset"
                                onPrevious={() => {
                                    void stepGlutenFactoryPreset(deviceId, -1);
                                }}
                                onNext={() => {
                                    void stepGlutenFactoryPreset(deviceId, 1);
                                }}
                            />
                        </div>
                        <GlutenPresetMenu deviceId={deviceId} presetName={patch.name} />
                    </>
                }
                actions={
                    <>
                        <Button
                            type="button"
                            size="panel"
                            aria-pressed={patch.deltaListen}
                            onClick={() => {
                                setGlutenParamWithAudio(deviceId, GLUTEN_PARAM_IDS.deltaListen, !patch.deltaListen);
                            }}
                        >
                            Delta
                        </Button>
                        <Button
                            type="button"
                            size="panel"
                            aria-pressed={patch.gainMatchBypass}
                            onClick={() => {
                                setGlutenParamWithAudio(
                                    deviceId,
                                    GLUTEN_PARAM_IDS.gainMatchBypass,
                                    !patch.gainMatchBypass
                                );
                            }}
                        >
                            Match
                        </Button>
                    </>
                }
                tabs={
                    <DawTabStrip
                        size="panel"
                        label="Gluten editor sections"
                        idPrefix={tabIdPrefix}
                        items={SECTIONS.map((name) => ({ id: name, label: name }))}
                        activeId={section}
                        onChange={selectSection}
                        panelId={panelId}
                    />
                }
            />
            <Stack
                as="section"
                ref={workspaceRef}
                aria-label="Gluten workspace"
                tabIndex={0}
                // While the readings stick to the bottom edge, the scroll padding keeps a focused control above them.
                className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain [--readout-strip-height:94px] @[24rem]:[--readout-strip-height:66px] @[43rem]:[--readout-strip-height:42px] [@container_device-window_(height>=400px)]:scroll-pb-(--readout-strip-height)"
            >
                {/* Directly inside the scroller, where the shared class can measure the room left of its edge. */}
                <Stack gap={3} shrink={false} className="device-window-content pt-3.5 pb-[11px]">
                    <section
                        aria-label="Gluten dynamics overview"
                        className="flex shrink-0 flex-col gap-[18px] @[46rem]:flex-row @[46rem]:items-start"
                    >
                        <GlutenCurveColumn deviceId={deviceId} patch={patch} />
                        <div className="@container flex min-w-0 flex-col gap-3.5 @[46rem]:flex-1">
                            {/* The meter stands beside the types from a 510px column, and across it below that. */}
                            <div className="flex flex-col gap-3.5 @[510px]:flex-row @[510px]:items-start">
                                <div className="min-w-0 @[510px]:flex-1">
                                    <GlutenTypeRow
                                        deviceId={deviceId}
                                        patch={patch}
                                        savedParameterValues={projectParameterValues}
                                    />
                                </div>
                                <div className="@[510px]:w-56 @[510px]:shrink-0">
                                    <GlutenReductionMeter
                                        deviceId={deviceId}
                                        label={`${patch.name} gain reduction meter`}
                                    />
                                </div>
                            </div>
                            {/*
                                One panel for every tab: what a tab chooses stands here, under the types. Its box
                                starts 12px above what it shows, so a scroll to it leaves that much free.
                            */}
                            <div
                                ref={tabPanelRef}
                                id={panelId}
                                role="tabpanel"
                                aria-labelledby={getDawTabId(tabIdPrefix, section)}
                                className="-mt-3 flex flex-col gap-3.5 pt-3"
                            >
                                {/* Beside the curve the history gives up what a tab's controls take. */}
                                <div className="flex flex-col gap-3.5 @[46rem]/panel:min-h-[222px]">
                                    {sectionContent}
                                    <div
                                        className={cn(
                                            'flex h-[222px] flex-col @[46rem]/panel:h-auto @[46rem]/panel:flex-1',
                                            section === 'Advanced'
                                                ? DROPPED_HISTORY_CLASS_NAME
                                                : '@[46rem]/panel:min-h-[108px]'
                                        )}
                                    >
                                        <GlutenLevelHistory deviceId={deviceId} />
                                    </div>
                                </div>
                                <GlutenKnobRow deviceId={deviceId} patch={patch} />
                            </div>
                        </div>
                    </section>
                </Stack>
                <GlutenReadoutStrip deviceId={deviceId} />
            </Stack>
        </div>
    );
};
