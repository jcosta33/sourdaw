import { type ReactElement, type ReactNode, useEffect, useRef, useState } from 'react';

import { XIcon } from 'lucide-react';

import { DawSettingGroup, DawSettingRow } from '#/components/daw/DawSettingRow';
import { Button } from '#/components/ui/button';
import { useStore } from '#/infra/store/useStore';
import { pluginScanStore, defaultPluginScanState } from '#/modules/PluginHost/stores';
import {
    addPluginFolder,
    cancelPluginScan,
    refreshPluginFolderGrants,
    removePluginFolder,
    removeScanPath,
    startPluginScan,
} from '#/modules/PluginHost/useCases';
import { getPlatformCapabilities, DISABLED_REASONS } from '#/utils/platformCapabilities';
import { READABLE_WHEN_UNAVAILABLE_CLASS_NAME } from '#/utils/Styles/readableText';

type PluginScanState = typeof defaultPluginScanState;

const PathRow = ({
    path,
    note,
    unavailable,
    removeLabel,
    onRemove,
}: {
    path: string;
    note?: string;
    unavailable?: boolean;
    removeLabel: string;
    onRemove: () => void;
}): ReactElement => (
    <li className="flex min-h-8 items-center gap-2.5">
        <span className="min-w-0 flex-1 truncate text-xs text-text-primary" title={path}>
            {path}
        </span>
        {note === undefined ? null : (
            <span
                className={
                    unavailable
                        ? 'max-w-1/2 text-caption text-pretty text-destructive'
                        : 'shrink-0 text-caption text-text-tertiary'
                }
            >
                {note}
            </span>
        )}
        <Button variant="ghost" size="icon-sm" onClick={onRemove} aria-label={removeLabel}>
            <XIcon className="size-3" aria-hidden="true" />
        </Button>
    </li>
);

const PluginPathList = ({
    state,
    onRemoveFolder,
}: {
    state: PluginScanState;
    onRemoveFolder: (path: string) => void;
}): ReactElement | null => {
    if (state.scanPaths.length === 0 && state.grantedFolders.length === 0) {
        return null;
    }
    return (
        // Pulled up so that the first 32px row centres on the 26px name beside it.
        <ul className="-mt-[3px] min-w-0 flex-1" aria-label="Plugin Paths">
            {state.scanPaths.map((path) => (
                <PathRow
                    key={path}
                    path={path}
                    removeLabel={`Remove path ${path}`}
                    onRemove={() => removeScanPath(path)}
                />
            ))}
            {state.grantedFolders.map((folder) => (
                <PathRow
                    key={folder.path}
                    path={folder.path}
                    note={folder.unavailableReason ?? 'Added folder'}
                    unavailable={folder.unavailableReason !== null}
                    removeLabel={`Remove plugin folder ${folder.path}`}
                    onRemove={() => onRemoveFolder(folder.path)}
                />
            ))}
        </ul>
    );
};

/** What the last scans turned up. Each row is there only while it has something to say. */
const ScanReports = ({ state }: { state: PluginScanState }): ReactElement => (
    <>
        {state.errors.length > 0 ? (
            <DawSettingRow label="Scan Errors">
                <ul className="flex min-w-0 flex-col gap-1 py-[5.5px] text-caption text-destructive">
                    {state.errors.map((error, index) => (
                        <li key={index}>{error}</li>
                    ))}
                </ul>
            </DawSettingRow>
        ) : null}

        {/* Notices say why a recognised format is not loaded after a scan that went fine, so they stay plain. */}
        {state.notices.length > 0 ? (
            <DawSettingRow label="Scan Notices">
                <ul className="flex min-w-0 flex-col gap-1 py-[5.5px] text-caption text-text-tertiary">
                    {state.notices.map((notice) => (
                        <li key={notice}>{notice}</li>
                    ))}
                </ul>
            </DawSettingRow>
        ) : null}

        {/* The host does not retry a binary whose helper crashed or hung until the user asks it to. */}
        {state.quarantined.length > 0 ? (
            <div className="text-[var(--color-accent-peach)]">
                <DawSettingRow label={`${state.quarantined.length} quarantined`}>
                    <div className="flex min-w-0 flex-1 flex-col items-start gap-1 py-[5.5px]">
                        {state.quarantined.map((entry) => (
                            <span key={entry.path} className="max-w-full truncate text-caption" title={entry.reason}>
                                {entry.path}
                            </span>
                        ))}
                        <Button
                            variant="default"
                            size="sm"
                            onClick={() => {
                                void startPluginScan({ retryQuarantined: true });
                            }}
                            disabled={state.isScanning}
                        >
                            Retry Quarantined
                        </Button>
                    </div>
                </DawSettingRow>
            </div>
        ) : null}
    </>
);

/** How many plugins the last scan found and when, with the keys that change that as its children. */
const PluginsFoundRow = ({
    state,
    folderStatus,
    folderError,
    children,
}: {
    state: PluginScanState;
    folderStatus: string | null;
    folderError: string | null;
    children: ReactNode;
}): ReactElement => {
    const isPartial = state.scanComplete === false;
    const lastScan = state.lastScanTime ? new Date(state.lastScanTime).toLocaleString() : 'Never';

    return (
        <DawSettingRow
            label={isPartial ? 'Plugins Found (partial)' : 'Plugins Found'}
            caption={
                <>
                    <p role="status" className="empty:hidden">
                        {folderStatus}
                    </p>
                    {folderError !== null ? (
                        <p role="alert" className="text-destructive">
                            {folderError}
                        </p>
                    ) : null}
                    {isPartial && !state.isScanning ? (
                        <p>The scan did not reach every plugin. Select Scan Now to try again.</p>
                    ) : null}
                </>
            }
        >
            <span className="text-xs text-text-primary tabular-nums">{state.scannedPlugins.length}</span>
            <span className="min-w-0 flex-1 truncate text-caption text-text-tertiary">
                <span>Last Scan</span> <span>{lastScan}</span>
            </span>
            {children}
        </DawSettingRow>
    );
};

/** The added folders' grants and what adding or removing one came to. */
function usePluginFolders(hasPluginScanning: boolean) {
    const [isAddingFolder, setIsAddingFolder] = useState(false);
    const [folderError, setFolderError] = useState<string | null>(null);
    const [folderStatus, setFolderStatus] = useState<string | null>(null);
    const addFolderButtonRef = useRef<HTMLButtonElement>(null);

    // The native grant store is the authority for added folders; the store
    // never restores them, so the list is read fresh each time settings open.
    useEffect(() => {
        if (!hasPluginScanning) {
            return;
        }
        const showRefreshFailure = async (): Promise<void> => {
            const outcome = await refreshPluginFolderGrants();
            if (!outcome.refreshed) {
                setFolderError(outcome.reason);
            }
        };
        void showRefreshFailure();
    }, [hasPluginScanning]);

    // The shell opens the picker and grants the folder it returns; the
    // renderer never names the path, so there is nothing to type here.
    const addFolder = async (): Promise<void> => {
        setIsAddingFolder(true);
        setFolderError(null);
        setFolderStatus(null);
        try {
            const outcome = await addPluginFolder();
            if (outcome.added) {
                setFolderStatus(`Added ${outcome.path}`);
            } else if ('reason' in outcome) {
                setFolderError(outcome.reason);
            }
        } finally {
            setIsAddingFolder(false);
        }
    };

    const removeFolder = async (path: string): Promise<void> => {
        setFolderError(null);
        setFolderStatus(null);
        const outcome = await removePluginFolder(path);
        if (!outcome.removed) {
            setFolderError(outcome.reason);
            return;
        }
        // The removed row took the focused Remove button with it; without
        // this, keyboard focus falls back to the document body.
        addFolderButtonRef.current?.focus();
        setFolderStatus(`Removed ${path}`);
    };

    return { isAddingFolder, folderError, folderStatus, addFolderButtonRef, addFolder, removeFolder };
}

export const PluginScanSettings = (): ReactElement => {
    const state = useStore(pluginScanStore, defaultPluginScanState);
    const { hasPluginScanning } = getPlatformCapabilities();
    const { isAddingFolder, folderError, folderStatus, addFolderButtonRef, addFolder, removeFolder } =
        usePluginFolders(hasPluginScanning);

    if (!hasPluginScanning) {
        return (
            <DawSettingGroup>
                <DawSettingRow label="Plugin Paths">
                    <p className="text-xs text-text-tertiary">{DISABLED_REASONS.pluginScanning}</p>
                </DawSettingRow>
            </DawSettingGroup>
        );
    }

    return (
        <DawSettingGroup>
            <DawSettingRow label="Plugin Paths">
                <PluginPathList
                    state={state}
                    onRemoveFolder={(path) => {
                        void removeFolder(path);
                    }}
                />
            </DawSettingRow>

            <PluginsFoundRow state={state} folderStatus={folderStatus} folderError={folderError}>
                <Button
                    ref={addFolderButtonRef}
                    variant="default"
                    size="sm"
                    onClick={() => {
                        void addFolder();
                    }}
                    disabled={isAddingFolder}
                >
                    Add Folder
                </Button>
                <Button
                    variant="default"
                    size="sm"
                    onClick={() => {
                        void startPluginScan();
                    }}
                    disabled={state.isScanning}
                >
                    {state.isScanning ? (
                        <span className={READABLE_WHEN_UNAVAILABLE_CLASS_NAME}>
                            {state.scanProgress
                                ? `Scanning ${state.scanProgress.scanned} of ${state.scanProgress.total}...`
                                : 'Scanning...'}
                        </span>
                    ) : (
                        'Scan Now'
                    )}
                </Button>
                {state.isScanning ? (
                    <Button
                        variant="default"
                        size="sm"
                        onClick={() => {
                            void cancelPluginScan();
                        }}
                    >
                        Cancel
                    </Button>
                ) : null}
            </PluginsFoundRow>

            <ScanReports state={state} />

            {/* Steinberg's trademark terms require this wherever the product names the format. */}
            <p className="mt-4 text-caption text-text-tertiary">
                VST is a registered trademark of Steinberg Media Technologies GmbH.
            </p>
        </DawSettingGroup>
    );
};
