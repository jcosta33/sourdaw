import { type ReactElement, type ReactNode, useState } from 'react';

import { DevicePanelHeaderProvider } from '#/components/daw/DevicePanelHeader';
import { Row } from '#/components/layout';
import { BacteriaPanel } from '#/modules/Bacteria/presentations/views';
import { hasOpenModalSurface, isNativeTextEditableTarget } from '#/modules/CommandInterface/useCases';
import { CrumbsPanel } from '#/modules/Crumbs/presentations/views';
import { CrustPanel } from '#/modules/Crust/presentations/views';
import { FermenterPanel } from '#/modules/Fermenter/presentations/views';
import { GlutenPanel } from '#/modules/Gluten/presentations/views';
import { GrandBoulePanel } from '#/modules/GrandBoule/presentations/views';
import { GrinderPanel } from '#/modules/Grinder/presentations/views';
import { LevainPanel } from '#/modules/Levain/presentations/views';
import { ProofPanel } from '#/modules/Proof/presentations/views';
import { ProofChamberPanel } from '#/modules/ProofChamber/presentations/views';
import { ToasterPanel } from '#/modules/Toaster/presentations/views';
import { TunerPanel } from '#/modules/Tuner/presentations/views';
import { YeastPanel } from '#/modules/Yeast/presentations/views';

import { showDevicePanel } from '../../../useCases/panels/devicePanels/showDevicePanel';
import { revealDeviceInInspector } from '../../../useCases/panels/revealDeviceInInspector';
import { ErrorBoundary } from '../../components/ErrorBoundary';
import { FloatingDevicePanel, type DevicePanelGeometry } from '../../components/FloatingDevicePanel';

import { DetachedPanelWindow } from './DetachedPanelWindow';

import type { SidebarPanelActions } from '#/modules/ContentBrowser/presentations/views';
import type { ActiveDevicePanel } from '../../hooks/useActiveDevicePanel';

// Device-panel emitters injected into the ContentBrowser Sidebar. The panel
// system is owned by Workspace; the browser only triggers it, so these stable
// singletons are passed in as callbacks (module-level — no per-render alloc).
// Each callback rides the single generic `panel.showDevice` event, naming the
// device type the browser button stands for.
export const SIDEBAR_PANEL_ACTIONS: SidebarPanelActions = {
    showBacteria: (deviceId) => showDevicePanel('bacteria', deviceId),
    showCrust: (deviceId) => showDevicePanel('crust', deviceId),
    showDevice: showDevicePanel,
    showDutchOven: (deviceId) => showDevicePanel('dutch-oven', deviceId),
    showGluten: (deviceId) => showDevicePanel('gluten', deviceId),
    showProof: (deviceId) => showDevicePanel('proof', deviceId),
    showScoring: (deviceId) => showDevicePanel('native-scoring', deviceId),
    showYeast: (deviceId) => showDevicePanel('yeast', deviceId),
    showCrumbs: (deviceId) => showDevicePanel('builtin-crumbs', deviceId),
    showFermenter: (deviceId) => showDevicePanel('fermenter', deviceId),
    showGrandBoule: (deviceId) => showDevicePanel('grand-boule', deviceId),
    showLevain: (deviceId) => showDevicePanel('levain', deviceId),
    showToaster: (deviceId) => showDevicePanel('toaster', deviceId),
    revealDevice: revealDeviceInInspector,
};

const DEVICE_ACCENTS = {
    lavender: { labelColor: 'text-[var(--color-accent-lavender)]' },
    peach: { labelColor: 'text-[var(--color-accent-peach)]' },
    amber: { labelColor: 'text-[var(--color-accent-amber)]' },
    cyan: { labelColor: 'text-[var(--color-accent-cyan)]' },
    rose: { labelColor: 'text-[var(--color-accent-rose)]' },
    copper: { labelColor: 'text-[var(--color-accent-copper)]' },
    mint: { labelColor: 'text-[var(--color-accent-mint)]' },
};

const DEVICE_EDITORS = {
    fermenter: {
        label: 'Fermenter',
        accent: DEVICE_ACCENTS.lavender,
        deviceColor: 'var(--color-device-fermenter)',
        render: (id: string) => <FermenterPanel deviceId={id} />,
    },
    toaster: {
        label: 'Toaster',
        accent: DEVICE_ACCENTS.peach,
        deviceColor: 'var(--color-device-toaster)',
        render: (id: string) => <ToasterPanel deviceId={id} />,
    },
    levain: {
        label: 'Levain',
        accent: DEVICE_ACCENTS.amber,
        deviceColor: 'var(--color-device-levain)',
        render: (id: string) => <LevainPanel deviceId={id} />,
    },
    proofChamber: {
        label: 'Dutch Oven',
        accent: DEVICE_ACCENTS.cyan,
        deviceColor: 'var(--color-device-dutch-oven)',
        render: (id: string) => <ProofChamberPanel deviceId={id} />,
    },
    gluten: {
        label: 'Gluten',
        accent: DEVICE_ACCENTS.peach,
        deviceColor: 'var(--color-device-gluten)',
        render: (id: string) => <GlutenPanel deviceId={id} />,
    },
    bacteria: {
        label: 'Bacteria',
        accent: DEVICE_ACCENTS.rose,
        deviceColor: 'var(--color-device-bacteria)',
        render: (id: string) => <BacteriaPanel deviceId={id} />,
    },
    grinder: {
        label: 'Grinder',
        accent: DEVICE_ACCENTS.copper,
        render: (id: string) => <GrinderPanel deviceId={id} />,
    },
    proof: {
        label: 'Proof',
        accent: DEVICE_ACCENTS.mint,
        deviceColor: 'var(--color-device-proof)',
        render: (id: string) => <ProofPanel deviceId={id} />,
    },
    scoring: {
        label: 'Scoring',
        accent: DEVICE_ACCENTS.mint,
        deviceColor: 'var(--color-device-scoring)',
        render: (id: string) => <TunerPanel deviceId={id} />,
    },
    yeast: {
        label: 'Yeast',
        accent: DEVICE_ACCENTS.peach,
        render: (id: string | null) => <YeastPanel deviceId={id} />,
    },
    crust: {
        label: 'Crust',
        accent: DEVICE_ACCENTS.cyan,
        deviceColor: 'var(--color-device-crust)',
        render: (id: string) => <CrustPanel deviceId={id} />,
    },
    sampler: {
        label: 'Crumbs',
        accent: DEVICE_ACCENTS.peach,
        deviceColor: 'var(--color-device-crumbs)',
        render: (id: string) => <CrumbsPanel deviceId={id} />,
    },
    grandBoule: {
        label: 'Grand Boule',
        accent: DEVICE_ACCENTS.amber,
        deviceColor: 'var(--color-device-grand-boule)',
        render: (id: string) => <GrandBoulePanel deviceId={id} />,
    },
};

function otherSurfaceOwnsDevicePanelEscape(dialog: Element | null, target: EventTarget | null): boolean {
    return (
        hasOpenModalSurface(dialog) ||
        (target instanceof Element &&
            (isNativeTextEditableTarget(target) ||
                target.closest('select, [role="listbox"], [aria-expanded="true"][aria-haspopup]') !== null))
    );
}

type DetachedDeviceSurfaceProps = {
    label: string;
    deviceColor?: string;
    children: ReactNode;
};

const DetachedDeviceSurface = ({ label, deviceColor, children }: DetachedDeviceSurfaceProps): ReactElement => {
    const [presetHost, setPresetHost] = useState<HTMLDivElement | null>(null);
    const [actionsHost, setActionsHost] = useState<HTMLDivElement | null>(null);
    const [tabsHost, setTabsHost] = useState<HTMLDivElement | null>(null);

    if (deviceColor === undefined) {
        return (
            <div
                role="dialog"
                aria-modal="false"
                aria-label={label}
                data-device-editor=""
                className="flex min-h-0 flex-1 flex-col overflow-hidden"
            >
                <div
                    data-testid="floating-device-panel-body"
                    className="relative isolate min-h-0 flex-1 overflow-auto overscroll-contain"
                >
                    <DevicePanelHeaderProvider hosts={null}>{children}</DevicePanelHeaderProvider>
                </div>
            </div>
        );
    }

    return (
        <div
            role="dialog"
            aria-modal="false"
            aria-label={label}
            data-device-editor=""
            className="flex min-h-0 flex-1 flex-col overflow-hidden [container:device-window/size] [--device-window-inset:15px]"
        >
            <Row
                shrink={false}
                gap={2.5}
                className="relative z-10 min-h-[39px] border-b border-shadow-edge px-(--device-window-inset) py-1.5 shadow-[0_1px_0_var(--color-edge-sheet)]"
            >
                <div className="flex min-w-0 shrink-0 items-center gap-2.5">
                    <span
                        aria-hidden="true"
                        className="h-4 w-[3px] shrink-0 rounded-[1px]"
                        style={{ backgroundColor: deviceColor }}
                    />
                    <span className="min-w-0 truncate text-[15px] [font-weight:var(--weight-medium)] leading-5 text-text-name">
                        {label}
                    </span>
                </div>
                <div
                    ref={setPresetHost}
                    data-testid="floating-device-panel-preset-scroller"
                    className="flex min-w-0 items-center has-[>:empty]:hidden"
                />
                <div
                    ref={setActionsHost}
                    data-testid="floating-device-panel-actions-scroller"
                    className="ml-auto flex min-w-0 items-center has-[>:empty]:hidden"
                />
            </Row>
            <div className="device-window-below-title min-h-0 flex-1">
                <div
                    ref={setTabsHost}
                    data-testid="floating-device-panel-tabs"
                    className="relative z-10 shrink-0 [--daw-tab-strip-end-inset:5px] [--daw-tab-strip-side-padding:var(--device-window-inset)] [&_button]:focus-visible:ring-inset"
                />
                <div
                    data-testid="floating-device-panel-body"
                    className="relative isolate min-h-0 flex-1 overflow-auto overscroll-contain [--device-window-width:100cqw]"
                >
                    <DevicePanelHeaderProvider hosts={{ preset: presetHost, actions: actionsHost, tabs: tabsHost }}>
                        {children}
                    </DevicePanelHeaderProvider>
                </div>
            </div>
        </div>
    );
};

type ActiveDeviceEditorProps = {
    panel: ActiveDevicePanel | null;
    onClose: () => void;
    detached?: boolean;
    onDetach?: () => void;
    onRedock?: () => void;
};

export const ActiveDeviceEditor = ({
    panel,
    onClose,
    detached = false,
    onDetach,
    onRedock,
}: ActiveDeviceEditorProps): ReactElement | null => {
    const [geometry, setGeometry] = useState<DevicePanelGeometry | null>(null);
    if (panel === null) {
        return null;
    }
    const { accent, render } = DEVICE_EDITORS[panel.kind];
    // A device with a colour gets the window row its panel can put controls in.
    const { label, deviceColor }: { label: string; deviceColor?: string } = DEVICE_EDITORS[panel.kind];
    const panelKey = JSON.stringify([panel.kind, panel.deviceId, panel.trackId]);
    const content = panel.kind === 'yeast' ? DEVICE_EDITORS.yeast.render(panel.deviceId) : render(panel.deviceId);

    if (detached && onRedock !== undefined) {
        return (
            <DetachedPanelWindow panelId="device" title={`Sourdaw — ${label}`} onRedock={onRedock}>
                <DetachedDeviceSurface key={panelKey} label={label} deviceColor={deviceColor}>
                    <ErrorBoundary variant="inline">{content}</ErrorBoundary>
                </DetachedDeviceSurface>
            </DetachedPanelWindow>
        );
    }

    return (
        <FloatingDevicePanel
            key={panelKey}
            label={label}
            {...accent}
            deviceColor={deviceColor}
            otherSurfaceOwnsEscape={otherSurfaceOwnsDevicePanelEscape}
            geometry={geometry}
            openingPointer={panel.openingPointer}
            setGeometry={setGeometry}
            onDetach={onDetach}
            onClose={onClose}
        >
            <ErrorBoundary variant="inline">{content}</ErrorBoundary>
        </FloatingDevicePanel>
    );
};
