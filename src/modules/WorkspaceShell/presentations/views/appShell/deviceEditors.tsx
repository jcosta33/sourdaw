import { type ReactElement, useState } from 'react';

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

type ActiveDeviceEditorProps = {
    panel: ActiveDevicePanel | null;
    onClose: () => void;
};

export const ActiveDeviceEditor = ({ panel, onClose }: ActiveDeviceEditorProps): ReactElement | null => {
    const [geometry, setGeometry] = useState<DevicePanelGeometry | null>(null);
    if (panel === null) {
        return null;
    }
    const { accent, render } = DEVICE_EDITORS[panel.kind];
    // A device with a colour gets the window row its panel can put controls in.
    const { label, deviceColor }: { label: string; deviceColor?: string } = DEVICE_EDITORS[panel.kind];
    return (
        <FloatingDevicePanel
            key={JSON.stringify([panel.kind, panel.deviceId, panel.trackId])}
            label={label}
            {...accent}
            deviceColor={deviceColor}
            otherSurfaceOwnsEscape={otherSurfaceOwnsDevicePanelEscape}
            geometry={geometry}
            openingPointer={panel.openingPointer}
            setGeometry={setGeometry}
            onClose={onClose}
        >
            <ErrorBoundary variant="inline">
                {panel.kind === 'yeast' ? DEVICE_EDITORS.yeast.render(panel.deviceId) : render(panel.deviceId)}
            </ErrorBoundary>
        </FloatingDevicePanel>
    );
};
