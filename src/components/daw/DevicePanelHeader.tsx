import { createContext, type ReactElement, type ReactNode, use } from 'react';
import { createPortal } from 'react-dom';

type DevicePanelHeaderHosts = { preset: HTMLElement | null; actions: HTMLElement | null };

const DevicePanelHeaderContext = createContext<DevicePanelHeaderHosts | null>(null);

type DevicePanelHeaderProviderProps = {
    /** The window row's two hosts, or null when the surrounding frame has no such row. */
    hosts: DevicePanelHeaderHosts | null;
    children: ReactNode;
};

export const DevicePanelHeaderProvider = ({ hosts, children }: DevicePanelHeaderProviderProps): ReactElement => (
    <DevicePanelHeaderContext value={hosts}>{children}</DevicePanelHeaderContext>
);

// The row, its groups and the gaps between keys let presses through to the move control; only what is in a
// group takes them. A disabled key keeps its own refusal of the pointer, so it cannot light up under it, and a
// press on it reaches the move control too.
const HeaderGroup = ({ children }: { children: ReactNode }): ReactElement | null => {
    if (children === undefined || children === null || children === false) {
        return null;
    }
    return (
        <div className="pointer-events-none flex min-w-0 max-w-full flex-wrap items-center gap-2.5 [&>*]:pointer-events-auto">
            {children}
        </div>
    );
};

type DevicePanelHeaderSlotsProps = {
    preset?: ReactNode;
    actions?: ReactNode;
};

/**
 * A device panel's share of its window's title row. The content is drawn in that row but stays part of the
 * panel, so it keeps the panel's state, context and React events. With no such row it is drawn in place.
 */
export const DevicePanelHeaderSlots = ({ preset, actions }: DevicePanelHeaderSlotsProps): ReactElement => {
    const hosts = use(DevicePanelHeaderContext);
    const presetGroup = <HeaderGroup>{preset}</HeaderGroup>;
    const actionsGroup = <HeaderGroup>{actions}</HeaderGroup>;

    if (hosts === null) {
        return (
            <div className="flex flex-wrap items-center gap-2.5">
                {presetGroup}
                {actionsGroup}
            </div>
        );
    }

    return (
        <>
            {hosts.preset === null ? null : createPortal(presetGroup, hosts.preset)}
            {hosts.actions === null ? null : createPortal(actionsGroup, hosts.actions)}
        </>
    );
};
