import type { getRecentProjects, listStoredProjects } from '#/modules/Project/useCases';

export type LaunchView = 'home' | 'all-projects' | 'loading';
export type RecentProject = ReturnType<typeof getRecentProjects>[number];
export type StoredProject = Awaited<ReturnType<typeof listStoredProjects>>[number];
export type ReadableStoredProject = Extract<StoredProject, { readonly status: 'readable' }>;

export const LOADING_QUIPS = [
    'Preheating the oven…',
    'Feeding the starter…',
    'Kneading the dough…',
    'Letting it rise…',
    'Proofing the mix…',
    'Scoring the loaf…',
    'Warming up the crust…',
    'Checking the gluten structure…',
    'Activating the yeast…',
    'Adding a pinch of reverb…',
    'Almost golden brown…',
];

export const RECENT_PROJECTS_LIMIT = 10;
export const PROJECT_ACTIVATION_FAILURE_MESSAGE = 'Failed to create a new project.';
export const UNSUPPORTED_DROP_MESSAGE = 'No supported audio or MIDI files were dropped.';

export const getRecentRowId = (key: string): string => `launch-recent-${key}`;

export const formatRelativeTime = (timestamp: number): string => {
    const diff = Date.now() - timestamp;
    const seconds = Math.floor(diff / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);
    if (seconds < 60) {
        return 'just now';
    }
    if (minutes < 60) {
        return `${String(minutes)}m ago`;
    }
    if (hours < 24) {
        return `${String(hours)}h ago`;
    }
    if (days < 7) {
        return `${String(days)}d ago`;
    }
    return new Date(timestamp).toLocaleDateString();
};
