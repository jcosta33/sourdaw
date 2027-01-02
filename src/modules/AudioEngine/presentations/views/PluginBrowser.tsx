import { type ReactElement, type ReactNode, useState } from 'react';

import { AlertCircle, ChevronDown, ChevronRight, Info, Plug, Plus, RefreshCw } from 'lucide-react';

import { DawBrowserGroupTitle } from '#/components/daw/DawBrowserGroupTitle';
import { BROWSER_SENTENCE_CLASS_NAME, DawBrowserRow } from '#/components/daw/DawBrowserRow';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { useStore } from '#/infra/store/useStore';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { pluginScanStore, defaultPluginScanState, type PluginScanState } from '#/modules/PluginHost/stores';
import {
    SUPPORTED_PLUGIN_FORMATS,
    cancelPluginScan,
    isSupportedPluginFormat,
    startPluginScan,
} from '#/modules/PluginHost/useCases';
import { getPlatformCapabilities } from '#/utils/platformCapabilities';

// A scanned-plugin row. The Plugin model type stays private to its module, so this
// consumer reads the shape it renders off the public store-state contract.
type ScannedPlugin = PluginScanState['scannedPlugins'][number];

type PluginBrowserProps = {
    selectedTrackId: string | null;
    searchQuery: string;
};

// Grouping follows the host's own supported set, so a format the host gains is
// never scanned, offered, and then missing a group to appear in.
const FORMAT_ORDER = SUPPORTED_PLUGIN_FORMATS;

const GROUP_TITLE = 'Plugins';
const REPORT_LINE_CLASS_NAME = 'text-[11px] leading-[1.3]';

const scanForPlugins = (): void => {
    void startPluginScan();
};

const loadPlugin = (pluginId: string, selectedTrackId: string | null): void => {
    void executeUserAppAction({
        type: 'loadExternalPlugin',
        payload: { pluginId, ...(selectedTrackId ? { trackId: selectedTrackId } : {}) },
    });
};

const describePlugin = ({ vendor, category }: ScannedPlugin, selectedTrackId: string | null): string => {
    // The scanner reports a category in lower case.
    const categoryName = category.charAt(0).toUpperCase() + category.slice(1);
    const identity = [vendor, categoryName].filter(Boolean).join(', ');
    const action = selectedTrackId ? 'Click to load onto selected track' : 'Click to create a new track';

    if (identity === '') {
        return action;
    }
    return `${identity}. ${action}`;
};

const matchesQuery = ({ name, vendor, category }: ScannedPlugin, query: string): boolean =>
    [name, vendor, category].some((field) => field.toLowerCase().includes(query));

/** A titled group of the browser: the title, the key that acts on the whole group, then the content, flat. */
const PluginGroup = ({ action, children }: { action?: ReactNode; children: ReactNode }): ReactElement => (
    <div role="group" aria-label={GROUP_TITLE} className="flex flex-col gap-0.5">
        <Row justify="between" className="h-[26px]">
            <DawBrowserGroupTitle tone="plain">{GROUP_TITLE}</DawBrowserGroupTitle>
            {action}
        </Row>
        <div className="flex flex-col">{children}</div>
    </div>
);

const RescanKey = ({ isScanning }: { isScanning: boolean }): ReactElement => (
    <Button
        size="sm"
        onClick={scanForPlugins}
        disabled={isScanning}
        aria-label="Rescan plugins"
        title="Rescan plugin directories"
    >
        Rescan
    </Button>
);

const ScanningLine = ({ progress }: { progress?: PluginScanState['scanProgress'] }): ReactElement => (
    <Row gap={2} className="h-[26px] px-1 text-[11px] leading-[1.3] text-text-secondary">
        <RefreshCw className="size-3 shrink-0" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">
            {progress ? `Scanning for plugins (${progress.scanned}/${progress.total})…` : 'Scanning for plugins…'}
        </span>
        <Button
            size="sm"
            onClick={() => {
                void cancelPluginScan();
            }}
        >
            Cancel
        </Button>
    </Row>
);

const NoPluginsFound = (): ReactElement => (
    <Stack gap={1} align="start">
        <p className={BROWSER_SENTENCE_CLASS_NAME}>No external plugins found</p>
        <div className="px-1">
            <Button size="sm" onClick={scanForPlugins}>
                Scan Plugins
            </Button>
        </div>
    </Stack>
);

const PluginRow = ({
    plugin,
    selectedTrackId,
}: {
    plugin: ScannedPlugin;
    selectedTrackId: string | null;
}): ReactElement => (
    <DawBrowserRow
        icon={Plug}
        label={plugin.name}
        description={describePlugin(plugin, selectedTrackId)}
        hoverMark={selectedTrackId ? Plus : undefined}
        isSinglePress
        onClick={() => {
            loadPlugin(plugin.id, selectedTrackId);
        }}
    />
);

type PluginFormatGroupProps = {
    format: string;
    plugins: readonly ScannedPlugin[];
    selectedTrackId: string | null;
    isCollapsed: boolean;
    onToggle: () => void;
};

const PluginFormatGroup = ({
    format,
    plugins,
    selectedTrackId,
    isCollapsed,
    onToggle,
}: PluginFormatGroupProps): ReactElement => (
    <div>
        <DawBrowserRow
            icon={isCollapsed ? ChevronRight : ChevronDown}
            label={format.toUpperCase()}
            count={plugins.length}
            isExpanded={!isCollapsed}
            onClick={onToggle}
        />
        {isCollapsed
            ? null
            : plugins.map((plugin) => <PluginRow key={plugin.id} plugin={plugin} selectedTrackId={selectedTrackId} />)}
    </div>
);

type PluginListProps = {
    plugins: readonly ScannedPlugin[];
    searchQuery: string;
    selectedTrackId: string | null;
    collapsedFormats: ReadonlySet<string>;
    onToggleFormat: (format: string) => void;
};

const PluginList = ({
    plugins,
    searchQuery,
    selectedTrackId,
    collapsedFormats,
    onToggleFormat,
}: PluginListProps): ReactElement => {
    const query = searchQuery.toLowerCase().trim();
    const matching = plugins.filter((plugin) => matchesQuery(plugin, query));

    if (matching.length === 0) {
        return <p className={BROWSER_SENTENCE_CLASS_NAME}>No plugins match "{query}"</p>;
    }

    const pluginsByFormat = FORMAT_ORDER.map((format) => ({
        format,
        plugins: matching.filter((plugin) => plugin.format.toLowerCase() === format),
    })).filter((group) => group.plugins.length > 0);

    return (
        <>
            {pluginsByFormat.map((group) => (
                <PluginFormatGroup
                    key={group.format}
                    format={group.format}
                    plugins={group.plugins}
                    selectedTrackId={selectedTrackId}
                    isCollapsed={collapsedFormats.has(group.format)}
                    onToggle={() => {
                        onToggleFormat(group.format);
                    }}
                />
            ))}
        </>
    );
};

/** What the last scan reported: its failures, then why a plugin the user owns is not listed. */
const ScanReport = ({ errors, notices }: Pick<PluginScanState, 'errors' | 'notices'>): ReactElement => (
    <>
        {errors.length > 0 ? (
            <div className="px-1 py-1">
                {errors.map((error, index) => (
                    <Row align="start" gap={1} className={`${REPORT_LINE_CLASS_NAME} text-destructive`} key={index}>
                        <AlertCircle className="size-3 shrink-0 mt-px" aria-hidden="true" />
                        <span>{error}</span>
                    </Row>
                ))}
            </div>
        ) : null}
        {/*
         * A missing plugin is the expected result of a healthy scan, so it reads
         * as muted information rather than as a failure.
         */}
        {notices.length > 0 ? (
            <div className="px-1 py-1">
                {notices.map((notice) => (
                    <Row
                        align="start"
                        gap={1}
                        className={`${REPORT_LINE_CLASS_NAME} text-muted-foreground`}
                        key={notice}
                    >
                        <Info className="size-3 shrink-0 mt-px" aria-hidden="true" />
                        <span>{notice}</span>
                    </Row>
                ))}
            </div>
        ) : null}
    </>
);

export const PluginBrowser = ({ selectedTrackId, searchQuery }: PluginBrowserProps): ReactElement => {
    const state = useStore(pluginScanStore, defaultPluginScanState);
    const [collapsedFormats, setCollapsedFormats] = useState<ReadonlySet<string>>(new Set());

    if (!getPlatformCapabilities().hasNativePlugins) {
        return (
            <PluginGroup>
                <p className={BROWSER_SENTENCE_CLASS_NAME}>CLAP and VST®3 plugins require the desktop app</p>
            </PluginGroup>
        );
    }

    const supportedPlugins = state.scannedPlugins.filter((plugin) => isSupportedPluginFormat(plugin.format));
    const hasPlugins = supportedPlugins.length > 0;
    const hasRescanKey = hasPlugins || state.isScanning;

    const toggleFormat = (format: string) => {
        setCollapsedFormats((previous) => {
            const next = new Set(previous);
            if (next.has(format)) {
                next.delete(format);
            } else {
                next.add(format);
            }
            return next;
        });
    };

    return (
        <PluginGroup action={hasRescanKey ? <RescanKey isScanning={state.isScanning} /> : null}>
            {state.isScanning ? <ScanningLine progress={state.scanProgress} /> : null}
            {hasRescanKey ? null : <NoPluginsFound />}
            {hasPlugins ? (
                <PluginList
                    plugins={supportedPlugins}
                    searchQuery={searchQuery}
                    selectedTrackId={selectedTrackId}
                    collapsedFormats={collapsedFormats}
                    onToggleFormat={toggleFormat}
                />
            ) : null}
            {state.isScanning ? null : <ScanReport errors={state.errors} notices={state.notices} />}
        </PluginGroup>
    );
};
