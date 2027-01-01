import { type TemplateCategory } from '../../models/ProjectTemplateTypes';

export type GalleryFilter = TemplateCategory | 'all';

/** The gallery's tabs, in order. */
export const TEMPLATE_TABS: readonly { id: GalleryFilter; label: string }[] = [
    { id: 'all', label: 'All' },
    { id: 'demo', label: 'Demos' },
    { id: 'music', label: 'Music' },
    { id: 'podcast', label: 'Podcast' },
    { id: 'film', label: 'Film' },
];

/** The category a card says to a screen reader. Demos sit under their own heading, so theirs carry none. */
export const TEMPLATE_CATEGORY_WORDS: Record<TemplateCategory, string | null> = {
    empty: 'Blank',
    demo: null,
    music: 'Music',
    podcast: 'Podcast',
    film: 'Film',
};
