import { type ReactElement, type ReactNode } from 'react';

import { type Track } from '../../../models/TrackViewTypes';
import { InspectorDetailHeader } from '../../components/Inspector/InspectorDetailHeader';

type DeviceViewHeaderProps = {
    deviceName: string;
    track: Track | undefined;
    kind?: string;
    onBack: () => void;
    actions?: ReactNode;
    /** What stays with the title while the view scrolls. */
    children?: ReactNode;
};

/** The head of a device's view, held at the top of the scrolling Inspector. */
export const DeviceViewHeader = ({
    deviceName,
    track,
    kind,
    onBack,
    actions,
    children,
}: DeviceViewHeaderProps): ReactElement => (
    <div
        data-device-view-header=""
        data-testid="device-inspector-header"
        className="sticky top-0 z-10 -mx-[11px] -mt-[13px] -mb-2 border-b border-border-soft bg-(--surface-plate-top) px-[11px] pt-[13px] pb-[7px]"
    >
        <InspectorDetailHeader
            title={<span className="block truncate">{deviceName}</span>}
            onBack={onBack}
            backLabel="Back to track"
            parentName={track?.name}
            // The master's strip stays neutral, whatever colour its track stores.
            color={track?.kind === 'master' ? undefined : track?.color}
            kind={kind}
            actions={actions}
        />
        {children}
    </div>
);
