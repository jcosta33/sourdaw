import { Fragment, type ReactElement, type RefObject } from 'react';

import { Sparkles } from 'lucide-react';

import { DawBrowserRow } from '#/components/daw/DawBrowserRow';
import { logger } from '#/infra/logger/appLogger';
import { useStore } from '#/infra/store/useStore';
import { compileLoadPresetActions, getFactoryPresets } from '#/modules/Arrangement/useCases';
import { PluginBrowser } from '#/modules/AudioEngine/presentations/views';
import { defaultPluginScanState, pluginScanStore, type PluginScanState } from '#/modules/PluginHost/stores';
import { isSupportedPluginFormat } from '#/modules/PluginHost/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { getPlatformCapabilities } from '#/utils/platformCapabilities';

import { type PluginDescriptorView as PluginDescriptor } from '../../../models/PluginDescriptorViewTypes';
import { type SoundPresetView as SoundPreset } from '../../../models/SoundPresetViewTypes';
import { executePresetLoad } from '../../../useCases/executePresetLoad';
import { BrowserRouteBody, BrowserRouteFooter } from '../../components/Sidebar/BrowserRouteBody';
import { EmptyState } from '../../components/Sidebar/EmptyState';
import { InstrumentCard } from '../../components/Sidebar/InstrumentCard';
import { PresetItem } from '../../components/Sidebar/PresetItem';
import { RouteGroup } from '../../components/Sidebar/RouteGroup';
import { SearchSummary } from '../../components/Sidebar/SearchSummary';
import { type PreviewHandle } from '../../hooks/usePreviewAudio';

import {
    EffectDeviceList,
    EFFECT_GROUPS,
    OTHER_EFFECTS_ICON,
    addDeviceThroughAction,
    findEffectGroup,
    type EffectPlugin,
    Music2,
} from './effectsTabHelpers';
import { type SidebarRoute, type SidebarPanelActions } from './SidebarTypes';
import { useRouteReturnFocus } from './useRouteReturnFocus';

const YEAST_DESCRIPTION = 'Arpeggiator · Chord Generator · Scale Quantizer';
const FX_PRESET_CATEGORIES = new Set(['fx', 'vocal']);
const PLAY_DOUGH_DEVICE_IDS = ['dutch-oven', 'gluten', 'grinder', 'bacteria', 'crust', 'proof'];

type ScannedPlugin = PluginScanState['scannedPlugins'][number];

function matchesScannedPlugin(plugin: ScannedPlugin, query: string): boolean {
    return (
        plugin.name.toLowerCase().includes(query) ||
        plugin.vendor.toLowerCase().includes(query) ||
        plugin.category.toLowerCase().includes(query)
    );
}

function countMatchingExternalPlugins(scannedPlugins: readonly ScannedPlugin[], query: string): number {
    if (!getPlatformCapabilities().hasNativePlugins) {
        return 0;
    }
    let count = 0;
    for (const plugin of scannedPlugins) {
        if (isSupportedPluginFormat(plugin.format) && matchesScannedPlugin(plugin, query)) {
            count += 1;
        }
    }
    return count;
}

function sortEffectsWithPremiumFirst(
    effects: readonly EffectPlugin[],
    renderCard: (id: string) => ReactElement | null
): EffectPlugin[] {
    return [...effects].sort((alpha, beta) => {
        const alphaIsPremium = renderCard(alpha.id) !== null;
        const betaIsPremium = renderCard(beta.id) !== null;
        if (alphaIsPremium && !betaIsPremium) {
            return -1;
        }
        if (!alphaIsPremium && betaIsPremium) {
            return 1;
        }
        return 0;
    });
}

type EffectsTabProps = {
    plugins: readonly PluginDescriptor[];
    selectedTrackId: string | null;
    searchQuery: string;
    currentRoute: SidebarRoute;
    /** Durable opener row id from the browser's per-tab route stack. */
    openedBy?: string | null;
    pushRoute: (route: SidebarRoute) => void;
    favorites: Set<string>;
    onToggleFavorite: (id: string) => void;
    preview: PreviewHandle;
    panelActions?: SidebarPanelActions;
    panelRef?: RefObject<HTMLElement | null>;
};

export const EffectsTab = ({
    plugins,
    selectedTrackId,
    searchQuery,
    currentRoute,
    openedBy,
    pushRoute,
    favorites,
    onToggleFavorite,
    preview,
    panelActions,
    panelRef,
}: EffectsTabProps): ReactElement => {
    const pluginScanState = useStore(pluginScanStore, defaultPluginScanState);
    const openRoute = useRouteReturnFocus({ currentRoute, rootRouteId: 'effects', pushRoute, openedBy, panelRef });
    const isEffectPlugin = (param: EffectPlugin) => param.category !== 'instrument' && param.id !== 'yeast';

    const effects = plugins.filter(isEffectPlugin);
    const query = searchQuery.toLowerCase().trim();

    const fxPresets = getFactoryPresets().filter((param) => FX_PRESET_CATEGORIES.has(param.category));

    const handleFxPresetClick = (preset: SoundPreset) => {
        const plan = compileLoadPresetActions({
            presetId: preset.id,
            ...(selectedTrackId ? { trackId: selectedTrackId } : {}),
        });
        if (!plan) {
            notifyUser('Preset cannot be applied to the current track.', 'error');
            return;
        }
        void executePresetLoad(plan).catch((error) => {
            // The toast names the outcome; the durable log keeps the reason the
            // load was refused diagnosable.
            logger.warn('executePresetLoad failed for FX preset:', error);
            notifyUser('Preset project changes require runtime retry or repair.', 'error');
        });
    };

    const addSelectedTrackDevice = (deviceType: string, afterApplied: (deviceId: string | null) => void): void => {
        addDeviceThroughAction(selectedTrackId, deviceType, (deviceId) => {
            if (deviceId !== null) {
                afterApplied(deviceId);
            }
        });
    };

    const addProof = (): void => {
        addSelectedTrackDevice('proof', (deviceId) => panelActions?.showProof(deviceId));
    };

    const addGluten = (): void => {
        addSelectedTrackDevice('gluten', (deviceId) => panelActions?.showGluten(deviceId));
    };

    const addCrust = (): void => {
        addSelectedTrackDevice('crust', (deviceId) => panelActions?.showCrust(deviceId));
    };

    const addDutchOven = (): void => {
        addSelectedTrackDevice('dutch-oven', (deviceId) => panelActions?.showDutchOven(deviceId));
    };

    const addScoring = (): void => {
        addSelectedTrackDevice('native-scoring', (deviceId) => panelActions?.showScoring(deviceId));
    };

    const addGrinder = (): void => {
        addSelectedTrackDevice('grinder', (deviceId) => panelActions?.showDevice('grinder', deviceId));
    };

    const addBacteria = (): void => {
        addSelectedTrackDevice('bacteria', (deviceId) => panelActions?.showBacteria(deviceId));
    };

    const addYeast = (): void => {
        // The new device's own id, not `null`: Yeast rack state is per device instance, so the panel must
        // open bound to the device it just added (issue #2422). A refused add opens nothing: a null id would
        // make the shell fall back to the track's existing Yeast and open that panel instead.
        addSelectedTrackDevice('yeast', (deviceId) => {
            if (deviceId !== null) {
                panelActions?.showYeast(deviceId);
            }
        });
    };

    const groupedEffects = new Map<string, EffectPlugin[]>();
    const uncategorized: EffectPlugin[] = [];

    for (const plugin of effects) {
        const group = findEffectGroup(plugin.id);
        if (group) {
            const existing = groupedEffects.get(group.id) ?? [];
            existing.push(plugin);
            groupedEffects.set(group.id, existing);
        } else {
            uncategorized.push(plugin);
        }
    }

    const visibleEffectGroups = EFFECT_GROUPS.filter((g) => (groupedEffects.get(g.id)?.length ?? 0) > 0);

    const renderPremiumCard = (id: string) => {
        switch (id) {
            case 'proof':
                return (
                    <InstrumentCard
                        deviceId="proof"
                        label="Proof"
                        kind="Mastering"
                        description="EQ · Multiband Dynamics · Imager"
                        onClick={addProof}
                    />
                );
            case 'gluten':
                return (
                    <InstrumentCard
                        deviceId="gluten"
                        label="Gluten"
                        kind="Compressor"
                        description="Bus compressor · SSL-style"
                        onClick={addGluten}
                    />
                );
            case 'crust':
                return (
                    <InstrumentCard
                        deviceId="crust"
                        label="Crust"
                        kind="Limiter"
                        description="Mastering-grade limiter"
                        onClick={addCrust}
                    />
                );
            case 'dutch-oven':
                return (
                    <InstrumentCard
                        deviceId="dutch-oven"
                        label="Dutch Oven"
                        kind="Reverb"
                        description="Dattorro plate · FDN · Convolution"
                        onClick={addDutchOven}
                    />
                );
            case 'native-scoring':
                return (
                    <InstrumentCard
                        deviceId="scoring"
                        label="Scoring"
                        kind="Tuner"
                        description="Peterson-grade strobe · Polyphonic"
                        onClick={addScoring}
                    />
                );
            case 'grinder':
                return (
                    <InstrumentCard
                        deviceId="grinder"
                        label="Grinder"
                        kind="Guitar amp"
                        description="Tube amp · Cabinet · Pedalboard · Neural capture"
                        onClick={addGrinder}
                    />
                );
            case 'bacteria':
                return (
                    <InstrumentCard
                        deviceId="bacteria"
                        label="Bacteria"
                        kind="Multi-effect"
                        description="Multi-band mangler · Distortion · Granular · Spectral"
                        onClick={addBacteria}
                    />
                );
            case 'yeast':
                return (
                    <InstrumentCard
                        deviceId="yeast"
                        label="Yeast"
                        kind="MIDI FX"
                        description={YEAST_DESCRIPTION}
                        onClick={addYeast}
                    />
                );
            default:
                return null;
        }
    };

    // Only the Yeast rack has a device add action. Standalone MIDI processor
    // factories are not device descriptors and cannot be added by name.
    const midiDevices = [{ id: 'yeast', search: `Yeast MIDI FX ${YEAST_DESCRIPTION}` }];
    const matches = midiDevices.filter((device) => device.search.toLowerCase().includes(query));
    const midiCards = matches.map(({ id }) => <Fragment key={id}>{renderPremiumCard(id)}</Fragment>);

    // The Play Dough cards keep this order whatever the catalog order is, and
    // a device absent from today's effects list shows no card.
    const playDoughCards = PLAY_DOUGH_DEVICE_IDS.filter((id) => effects.some((plugin) => plugin.id === id)).map(
        (id) => <Fragment key={id}>{renderPremiumCard(id)}</Fragment>
    );

    if (query) {
        const filteredFxPresets = fxPresets.filter(
            (preset) =>
                preset.name.toLowerCase().includes(query) ||
                preset.tags.some((tag) => tag.toLowerCase().includes(query))
        );
        const filteredEffects = sortEffectsWithPremiumFirst(
            effects.filter(
                (param) => param.name.toLowerCase().includes(query) || param.category.toLowerCase().includes(query)
            ),
            renderPremiumCard
        );
        const matchingExternalPluginsCount = countMatchingExternalPlugins(pluginScanState.scannedPlugins, query);
        const total =
            filteredEffects.length + filteredFxPresets.length + midiCards.length + matchingExternalPluginsCount;

        return (
            <BrowserRouteBody>
                <SearchSummary count={total} query={query} />
                {total === 0 ? <EmptyState message="No effects found." /> : null}
                {filteredEffects.length > 0 ? (
                    <RouteGroup heading="Audio FX" tone="plain" className="pt-[11px]" cardGapClassName="gap-[7px]">
                        <EffectDeviceList
                            plugins={filteredEffects}
                            renderCard={renderPremiumCard}
                            selectedTrackId={selectedTrackId}
                            panelActions={panelActions}
                        />
                    </RouteGroup>
                ) : null}
                {midiCards.length > 0 ? (
                    <RouteGroup heading="MIDI FX" tone="plain" className="pt-[11px]" cardGapClassName="gap-[7px]">
                        {midiCards}
                    </RouteGroup>
                ) : null}
                {filteredFxPresets.length > 0 ? (
                    <RouteGroup heading="FX Chain Presets" tone="plain" className="pt-[11px]">
                        {filteredFxPresets.map((preset) => (
                            <PresetItem
                                key={preset.id}
                                preset={preset}
                                selectedTrackId={selectedTrackId}
                                favorites={favorites}
                                onToggleFavorite={onToggleFavorite}
                                onClick={() => handleFxPresetClick(preset)}
                                preview={preview}
                            />
                        ))}
                    </RouteGroup>
                ) : null}
                <BrowserRouteFooter bleedRight>
                    <PluginBrowser selectedTrackId={selectedTrackId} searchQuery={searchQuery} />
                </BrowserRouteFooter>
            </BrowserRouteBody>
        );
    }

    if (currentRoute.id === 'effects-fxpresets') {
        return (
            <BrowserRouteBody>
                {fxPresets.length > 0 ? (
                    <div className="flex flex-col">
                        {fxPresets.map((preset) => (
                            <PresetItem
                                key={preset.id}
                                preset={preset}
                                selectedTrackId={selectedTrackId}
                                favorites={favorites}
                                onToggleFavorite={onToggleFavorite}
                                onClick={() => handleFxPresetClick(preset)}
                                preview={preview}
                            />
                        ))}
                    </div>
                ) : (
                    <EmptyState message="No FX chain presets." />
                )}
            </BrowserRouteBody>
        );
    }

    if (currentRoute.id === 'effects-midifx') {
        return <BrowserRouteBody>{midiCards}</BrowserRouteBody>;
    }

    if (currentRoute.id.startsWith('effects-audiofx-')) {
        const groupId = currentRoute.id.replace('effects-audiofx-', '');
        const items = groupId === 'other' ? uncategorized : (groupedEffects.get(groupId) ?? []);

        // Sort items so premium plugins are pinned to the top
        const sortedItems = [...items].sort((alpha, b) => {
            const aIsPremium = !!renderPremiumCard(alpha.id);
            const bIsPremium = !!renderPremiumCard(b.id);
            if (aIsPremium && !bIsPremium) {
                return -1;
            }
            if (!aIsPremium && bIsPremium) {
                return 1;
            }
            return alpha.name.localeCompare(b.name);
        });

        return (
            <BrowserRouteBody>
                {sortedItems.length === 0 ? <EmptyState message="Empty category." /> : null}
                <EffectDeviceList
                    plugins={sortedItems}
                    renderCard={renderPremiumCard}
                    selectedTrackId={selectedTrackId}
                    panelActions={panelActions}
                />
            </BrowserRouteBody>
        );
    }

    return (
        <BrowserRouteBody>
            {playDoughCards.length > 0 ? (
                <RouteGroup heading="Play Dough" tone="play-dough" cardGapClassName="gap-[7px]">
                    {playDoughCards}
                </RouteGroup>
            ) : null}
            <RouteGroup heading="Standard Grain" tone="plain" className="pt-[11px]">
                {visibleEffectGroups.map((group) => {
                    const route = { id: `effects-audiofx-${group.id}`, title: group.label };
                    return (
                        <DawBrowserRow
                            key={group.id}
                            icon={group.icon}
                            label={group.label}
                            description={group.description}
                            routeId={route.id}
                            onClick={() => openRoute(route)}
                        />
                    );
                })}
                {uncategorized.length > 0 ? (
                    <DawBrowserRow
                        icon={OTHER_EFFECTS_ICON}
                        label="Other"
                        description="Miscellaneous"
                        routeId="effects-audiofx-other"
                        onClick={() => openRoute({ id: 'effects-audiofx-other', title: 'Other' })}
                    />
                ) : null}
                {fxPresets.length > 0 ? (
                    <DawBrowserRow
                        icon={Sparkles}
                        label="Effect Chains"
                        description="Vocals & mastering"
                        routeId="effects-fxpresets"
                        onClick={() => openRoute({ id: 'effects-fxpresets', title: 'Effect Chains' })}
                    />
                ) : null}
                <DawBrowserRow
                    icon={Music2}
                    label="MIDI Effects"
                    description="Arps, chords & scales"
                    routeId="effects-midifx"
                    onClick={() => openRoute({ id: 'effects-midifx', title: 'MIDI Effects' })}
                />
            </RouteGroup>
            <BrowserRouteFooter bleedRight>
                <PluginBrowser selectedTrackId={selectedTrackId} searchQuery={searchQuery} />
            </BrowserRouteFooter>
        </BrowserRouteBody>
    );
};
