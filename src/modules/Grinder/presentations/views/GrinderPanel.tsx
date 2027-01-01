import { type KeyboardEvent, type ReactElement, useRef } from 'react';

import { DawSearchInput } from '#/components/daw/DawSearchInput';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';

import { type GrinderPatch, type GrinderUiSection } from '../../models/GrinderPatch';

import { GrinderAmpSection } from './grinderPanel/GrinderAmpSection';
import { GrinderBrowserSection } from './grinderPanel/GrinderBrowserSection';
import { GrinderCabSection } from './grinderPanel/GrinderCabSection';
import { GrinderDriveSection } from './grinderPanel/GrinderDriveSection';
import { GrinderLabSection } from './grinderPanel/GrinderLabSection';
import { GrinderNeuralSection } from './grinderPanel/GrinderNeuralSection';
import { SECTION_TABS } from './grinderPanel/grinderPanelModel';
import { GrinderStatusStrip } from './grinderPanel/GrinderStatusStrip';
import { GrinderToneControls } from './grinderPanel/GrinderToneControls';
import { type GrinderNeuralLibrary } from './grinderPanel/useGrinderNeuralLibrary';
import { useGrinderPanel } from './grinderPanel/useGrinderPanel';

function scrollTarget(event: KeyboardEvent<HTMLElement>, region: HTMLElement): number | undefined {
    if (event.key === 'PageUp') {
        return region.scrollTop - region.clientHeight;
    }
    if (event.key === 'PageDown') {
        return region.scrollTop + region.clientHeight;
    }
    if (event.key === 'Home') {
        return 0;
    }
    if (event.key === 'End') {
        return region.scrollHeight - region.clientHeight;
    }
    return undefined;
}

function scrollControls(event: KeyboardEvent<HTMLElement>): void {
    const region = event.currentTarget;
    if (
        event.target !== region ||
        event.defaultPrevented ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
    ) {
        return;
    }
    const max = region.scrollHeight - region.clientHeight;
    if (max <= 0) {
        return;
    }
    const next = scrollTarget(event, region);
    if (next === undefined) {
        return;
    }
    event.preventDefault();
    region.scrollTop = Math.max(0, Math.min(max, next));
}

function FocusGrinderControls({ onFocus }: { onFocus: () => void }): ReactElement {
    return (
        <button
            type="button"
            className="sr-only focus-visible:not-sr-only focus-visible:absolute focus-visible:top-2 focus-visible:left-2 focus-visible:z-10 focus-visible:rounded-sm focus-visible:bg-primary focus-visible:px-3 focus-visible:py-1.5 focus-visible:text-sm focus-visible:text-primary-foreground"
            onClick={onFocus}
        >
            Focus Grinder controls
        </button>
    );
}

function SectionTabs({
    section,
    onSelect,
}: {
    section: GrinderUiSection;
    onSelect: (section: GrinderUiSection) => void;
}): ReactElement {
    return (
        <Row
            align="stretch"
            wrap
            gap={1.5}
            role="group"
            aria-label="Grinder sections"
            className="[&>button]:min-h-6 [&>button]:transform-none [&>button]:px-1 [&>button]:py-0.5 [&>button]:text-xs [&>button]:tracking-normal @[36rem]/grinder:[&>button]:px-2 @[36rem]/grinder:[&>button]:tracking-[0.24em]"
        >
            {SECTION_TABS.map((tab) => {
                const active = section === tab.id;
                return (
                    <Button
                        variant="bare"
                        size="bare"
                        key={tab.id}
                        type="button"
                        aria-pressed={active}
                        className={`grinder-tab ${active ? 'grinder-tab-active' : ''}`}
                        onClick={() => onSelect(tab.id)}
                    >
                        <span>{tab.label}</span>
                    </Button>
                );
            })}
        </Row>
    );
}

function GrinderActiveSection({
    deviceId,
    patch,
    replacePatch,
    section,
    neuralLibrary,
}: {
    deviceId: string;
    patch: GrinderPatch;
    replacePatch: (next: GrinderPatch) => void;
    section: GrinderUiSection;
    neuralLibrary: GrinderNeuralLibrary;
}): ReactElement | null {
    if (section === 'amp') {
        return <GrinderAmpSection deviceId={deviceId} patch={patch} replacePatch={replacePatch} />;
    }
    if (section === 'drive') {
        return <GrinderDriveSection deviceId={deviceId} patch={patch} />;
    }
    if (section === 'cab') {
        return <GrinderCabSection deviceId={deviceId} patch={patch} replacePatch={replacePatch} />;
    }
    if (section === 'neural') {
        return (
            <GrinderNeuralSection
                deviceId={deviceId}
                patch={patch}
                replacePatch={replacePatch}
                neuralLibrary={neuralLibrary}
            />
        );
    }
    if (section === 'lab') {
        return <GrinderLabSection deviceId={deviceId} patch={patch} />;
    }
    return null;
}

export const GrinderPanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    const panel = useGrinderPanel(deviceId);
    const controlsRef = useRef<HTMLElement>(null);

    return (
        <div className="@container/grinder relative h-full min-h-0 min-w-0">
            <FocusGrinderControls onFocus={() => controlsRef.current?.focus({ preventScroll: true })} />
            <section
                ref={controlsRef}
                tabIndex={-1}
                onKeyDown={scrollControls}
                aria-label="Grinder controls"
                className="grinder-faceplate flex h-full min-h-0 min-w-0 flex-col gap-2 overflow-y-auto overscroll-contain p-2 [&>*]:shrink-0"
            >
                <DawSearchInput
                    value={panel.query}
                    onChange={panel.changeSearch}
                    placeholder="Search presets"
                    aria-label="Search Grinder presets"
                    variant="ghost"
                    inputClassName="placeholder:text-text-primary/85"
                    className="max-w-80 rounded-[18px] border border-white/6 bg-black/20 px-2"
                />
                <SectionTabs
                    section={panel.section}
                    onSelect={(next) => {
                        panel.selectSection(next);
                        if (controlsRef.current) {
                            controlsRef.current.scrollTop = 0;
                        }
                    }}
                />
                <Row align="stretch" wrap gap={2} className="shrink-0">
                    <GrinderToneControls deviceId={deviceId} patch={panel.patch} />
                </Row>
                <div hidden={panel.section !== 'browse'}>
                    <GrinderBrowserSection
                        deviceId={deviceId}
                        state={panel.state}
                        replacePatch={panel.replacePatch}
                        query={panel.query}
                        category={panel.category}
                        setCategory={panel.setCategory}
                    />
                </div>
                <GrinderActiveSection
                    deviceId={deviceId}
                    patch={panel.patch}
                    replacePatch={panel.replacePatch}
                    section={panel.section}
                    neuralLibrary={panel.neuralLibrary}
                />
                <GrinderStatusStrip deviceId={deviceId} />
            </section>
        </div>
    );
};
