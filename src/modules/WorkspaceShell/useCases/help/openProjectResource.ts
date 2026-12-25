import { PROJECT_LINKS } from '../../models/projectLinks';

const RESOURCE_URLS = {
    licenses: '/legal/THIRD-PARTY-NOTICES.md',
    source: PROJECT_LINKS.source,
    discussions: PROJECT_LINKS.discussions,
    bugReport: PROJECT_LINKS.bugReport,
} as const;

/** Opens one of the application's own pages outside the workspace. */
export function openProjectResource(resource: keyof typeof RESOURCE_URLS): void {
    window.open(RESOURCE_URLS[resource], '_blank', 'noopener,noreferrer');
}
