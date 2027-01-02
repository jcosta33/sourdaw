import {
    AUDIO_LATENCY_PROFILES,
    DEFAULT_AUDIO_LATENCY_PROFILE,
    isAudioLatencyProfile,
    type AudioLatencyProfile,
} from '#/infra/audioContext/audioLatencyProfile';
import { TIMELINE_MINIMAP_DEFAULT_HEIGHT } from '#/utils/TimelineMinimap/timelineMinimapHeight';

export { DEFAULT_AUDIO_LATENCY_PROFILE, isAudioLatencyProfile };
export type { AudioLatencyProfile };

export type GridSnapOption =
    'bar' | 'beat' | '1/2' | '1/4' | '1/8' | '1/16' | '1/32' | '1/4T' | '1/8T' | '1/16T' | '1/4D' | '1/8D' | 'off';

type GridSnapFamily = 'straight' | 'triplet' | 'dotted' | 'off';

// Labels are note values in 4/4 — one beat is the 1/4 note — matching the
// piano-roll toolbar's Snap pills and the quantize menus (#4848), so the same
// token names the same grid on every surface. The `value` tokens are the
// persisted identifiers (preferences and projects) and keep their historical
// beat-fraction spelling; only `label` carries the convention.
export const GRID_SNAP_OPTIONS: { value: GridSnapOption; label: string; beats: number; family: GridSnapFamily }[] = [
    { value: 'bar', label: '1/1', beats: 4, family: 'straight' },
    { value: 'beat', label: '1/4', beats: 1, family: 'straight' },
    { value: '1/2', label: '1/8', beats: 0.5, family: 'straight' },
    { value: '1/4', label: '1/16', beats: 0.25, family: 'straight' },
    { value: '1/8', label: '1/32', beats: 0.125, family: 'straight' },
    { value: '1/16', label: '1/64', beats: 0.0625, family: 'straight' },
    { value: '1/32', label: '1/128', beats: 0.03125, family: 'straight' },
    // Triplets are two thirds of their straight sibling — three of them fill the
    // span of two. They were twice that, which made every triplet grid *coarser*
    // than the straight option it is named after (stored `1/4T` snapped wider
    // than stored `1/4`).
    { value: '1/4T', label: '1/16 triplet', beats: (2 / 3) * 0.25, family: 'triplet' },
    { value: '1/8T', label: '1/32 triplet', beats: (2 / 3) * 0.125, family: 'triplet' },
    { value: '1/16T', label: '1/64 triplet', beats: (2 / 3) * 0.0625, family: 'triplet' },
    { value: '1/4D', label: '1/16 dotted', beats: 0.375, family: 'dotted' },
    { value: '1/8D', label: '1/32 dotted', beats: 0.1875, family: 'dotted' },
    { value: 'off', label: 'Off', beats: 0, family: 'off' },
];

export function gridSnapBeats(option: GridSnapOption): number {
    const entry = GRID_SNAP_OPTIONS.find((output) => output.value === option);
    return entry?.beats ?? 0;
}

const AUDIO_LATENCY_PROFILE_LABELS: Record<AudioLatencyProfile, string> = {
    lowLatency: 'Low latency',
    highCapacity: 'High capacity',
};

export const AUDIO_LATENCY_PROFILE_OPTIONS: Array<{ value: AudioLatencyProfile; label: string }> =
    AUDIO_LATENCY_PROFILES.map((value) => ({ value, label: AUDIO_LATENCY_PROFILE_LABELS[value] }));

export type SoloModePreference = 'sip' | 'pfl';

export const AUTO_SAVE_INTERVAL_OPTIONS = [
    { value: 30_000, label: '30 seconds' },
    { value: 60_000, label: '1 minute' },
    { value: 120_000, label: '2 minutes' },
    { value: 300_000, label: '5 minutes' },
] as const;

export type AutoSaveIntervalMs = (typeof AUTO_SAVE_INTERVAL_OPTIONS)[number]['value'];

export function isAutoSaveIntervalMs(value: unknown): value is AutoSaveIntervalMs {
    return AUTO_SAVE_INTERVAL_OPTIONS.some((option) => option.value === value);
}

export const AUTO_BACKUP_INTERVAL_OPTIONS = [
    { value: 60_000, label: '1 minute' },
    { value: 300_000, label: '5 minutes' },
    { value: 600_000, label: '10 minutes' },
    { value: 900_000, label: '15 minutes' },
    { value: 1_800_000, label: '30 minutes' },
] as const;

export type AutoBackupIntervalMs = (typeof AUTO_BACKUP_INTERVAL_OPTIONS)[number]['value'];

export function isAutoBackupIntervalMs(value: unknown): value is AutoBackupIntervalMs {
    return AUTO_BACKUP_INTERVAL_OPTIONS.some((option) => option.value === value);
}

export const AUTO_BACKUP_MAX_COUNT_OPTIONS = [
    { value: 5, label: '5 backups' },
    { value: 10, label: '10 backups' },
    { value: 20, label: '20 backups' },
    { value: 50, label: '50 backups' },
] as const;

export type AutoBackupMaxCount = (typeof AUTO_BACKUP_MAX_COUNT_OPTIONS)[number]['value'];

export function isAutoBackupMaxCount(value: unknown): value is AutoBackupMaxCount {
    return AUTO_BACKUP_MAX_COUNT_OPTIONS.some((option) => option.value === value);
}

// 3: `recordCountIn` became live for new projects and its shipped default
// moved 1 → 0 (Off). preferencesStore rewrites a stored 1 under schema 1–2 —
// it could only be the never-consumed old default — while an explicit 2 or 4
// and any current-schema choice survive (see its schema migrations).
export const PREFERENCES_SCHEMA_VERSION = 3;

export const UI_SCALE_MIN = 0.5;
export const UI_SCALE_MAX = 2;
export const DEFAULT_UI_SCALE = 1;
export const DEFAULT_ELASTIC_TRANSIENT_SENSITIVITY = 0.5;

export function normalizeUiScale(value: unknown): number {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < UI_SCALE_MIN || value > UI_SCALE_MAX) {
        return DEFAULT_UI_SCALE;
    }
    return value;
}

export function normalizeElasticTransientSensitivity(value: unknown): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return DEFAULT_ELASTIC_TRANSIENT_SENSITIVITY;
    }
    return Math.max(0, Math.min(1, value));
}

/** How many hosted provider identities the backend question remembers, and how long one may be. */
export const HOSTED_BACKEND_QUESTION_MAX_IDENTITIES = 16;
export const HOSTED_BACKEND_QUESTION_MAX_IDENTITY_LENGTH = 2048;

/**
 * The hosted provider a saved configuration names, as the backend question remembers it: the
 * provider kind, or an OpenAI-compatible endpoint by its normalized base URL. Model and key are not
 * part of it, so a new model or key for the same provider is not asked about again.
 */
export function hostedBackendQuestionIdentity(input: {
    provider: 'anthropic' | 'openai' | 'openai-compatible';
    baseUrl: string;
}): string {
    if (input.provider !== 'openai-compatible') {
        return input.provider;
    }
    return `openai-compatible ${normalizeHostedBaseUrl(input.baseUrl)}`;
}

/** The base URL as the provider configuration stores it: parsed, with no trailing slash. */
function normalizeHostedBaseUrl(baseUrl: string): string {
    const trimmed = baseUrl.trim();
    try {
        return new URL(trimmed).toString().replace(/\/$/u, '');
    } catch {
        return trimmed;
    }
}

export function isHostedBackendQuestionIdentityList(value: unknown): value is string[] {
    return (
        Array.isArray(value) &&
        value.length <= HOSTED_BACKEND_QUESTION_MAX_IDENTITIES &&
        value.every(
            (identity) =>
                typeof identity === 'string' &&
                identity.length > 0 &&
                identity.length <= HOSTED_BACKEND_QUESTION_MAX_IDENTITY_LENGTH
        )
    );
}

export type Preferences = {
    preferencesSchemaVersion: number;
    trackHeight: 'compact' | 'normal' | 'large';
    colorblindMode: boolean;
    autoSave: boolean;
    autoSaveIntervalMs: AutoSaveIntervalMs;
    autoBackupEnabled: boolean;
    autoBackupIntervalMs: AutoBackupIntervalMs;
    autoBackupMaxCount: AutoBackupMaxCount;
    checkForUpdatesAutomatically: boolean;
    snapToGrid: boolean;
    snapToZeroCrossing: boolean;
    gridSubdivision: GridSnapOption;
    showMinimap: boolean;
    timelineMinimapHeight: number;
    theme: 'dark' | 'light' | 'system';
    uiScale: number;
    elasticTransientSensitivity: number;
    panelPlacementSidebar: 'left' | 'right';
    panelPlacementInspector: 'left' | 'right';
    panelPlacementChat: 'left' | 'right';
    panelPlacementAi: 'left' | 'right';
    audioLatencyProfile: AudioLatencyProfile;
    metronomeEnabled: boolean;
    metronomeVolume: number;
    recordCountIn: 0 | 1 | 2 | 4;
    defaultVelocity: number;
    midiInputChannel: number | 'all';
    soloMode: SoloModePreference;
    preRollEnabled: boolean;
    preRollBars: 1 | 2 | 4;
    /**
     * Hosted providers the user was already asked to select while the backend was Automatic. Identities
     * only (`hostedBackendQuestionIdentity`), never a key or anything secret.
     */
    hostedBackendQuestionAsked: string[];
};

export const defaultPreferences: Preferences = {
    preferencesSchemaVersion: PREFERENCES_SCHEMA_VERSION,
    trackHeight: 'normal',
    colorblindMode: false,
    autoSave: true,
    autoSaveIntervalMs: 30_000,
    autoBackupEnabled: true,
    autoBackupIntervalMs: 300_000,
    autoBackupMaxCount: 10,
    checkForUpdatesAutomatically: false,
    snapToGrid: true,
    snapToZeroCrossing: true,
    gridSubdivision: '1/4',
    showMinimap: true,
    timelineMinimapHeight: TIMELINE_MINIMAP_DEFAULT_HEIGHT,
    theme: 'system',
    uiScale: DEFAULT_UI_SCALE,
    elasticTransientSensitivity: DEFAULT_ELASTIC_TRANSIENT_SENSITIVITY,
    panelPlacementSidebar: 'left',
    panelPlacementInspector: 'right',
    panelPlacementChat: 'right',
    panelPlacementAi: 'right',
    audioLatencyProfile: DEFAULT_AUDIO_LATENCY_PROFILE,
    metronomeEnabled: false,
    metronomeVolume: 0.5,
    // Shipped default is Off: honoring the preference for new projects must
    // keep the historical no-count-in transport behavior until the user
    // changes the preference themselves.
    recordCountIn: 0,
    defaultVelocity: 100,
    midiInputChannel: 'all',
    soloMode: 'sip',
    preRollEnabled: false,
    preRollBars: 2,
    hostedBackendQuestionAsked: [],
};

export const TRACK_HEIGHT_VALUES: Record<Preferences['trackHeight'], number> = {
    compact: 40,
    normal: 64,
    large: 96,
};
