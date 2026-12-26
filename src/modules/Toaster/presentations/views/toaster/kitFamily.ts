import { PAD_COLORS } from '#/utils/UI/padColors';

export type KitFamilyId = 'machines' | 'club' | 'beats' | 'played' | 'texture';

type KitFamily = {
    id: KitFamilyId;
    name: string;
    /** The pad colour its heading and drawing are tinted from. */
    color: string;
    /** Category tags, in the order their kits are listed. */
    categories: readonly string[];
};

type TaggedKit = { tags: readonly string[] };

export type KitFamilyGroup<Kit extends TaggedKit> = KitFamily & { kits: Kit[] };

const CATCH_ALL_FAMILY: KitFamilyId = 'texture';

/** The trays of the kit page. Only how the page is laid out: the header's arrows and saved kits know nothing of it. */
const KIT_FAMILIES: readonly KitFamily[] = [
    {
        id: 'machines',
        name: 'Machines',
        color: PAD_COLORS[0],
        categories: ['init', '808', '909', 'sp1200', 'fm'],
    },
    {
        id: 'club',
        name: 'Club',
        color: PAD_COLORS[2],
        categories: ['house', 'techno', 'garage', 'dnb', 'edm'],
    },
    { id: 'beats', name: 'Beats', color: PAD_COLORS[3], categories: ['lofi', 'trap', 'reggaeton'] },
    {
        id: 'played',
        name: 'Played',
        color: PAD_COLORS[5],
        categories: ['acoustic', 'jazz', 'world', 'afrobeat', 'latin'],
    },
    {
        id: 'texture',
        name: 'Texture',
        color: PAD_COLORS[7],
        categories: ['ambient', 'cinematic', 'industrial', 'glitch'],
    },
];

const KNOWN_CATEGORIES = new Set(KIT_FAMILIES.flatMap((family) => family.categories));

export function getKitCategory(kit: TaggedKit): string {
    return kit.tags[1] ?? 'kit';
}

/** Every family, also one without a kit. A kit no family knows closes the catch-all one, so none can disappear. */
export function groupKitsByFamily<Kit extends TaggedKit>(kits: readonly Kit[]): KitFamilyGroup<Kit>[] {
    const unknown = kits.filter((kit) => !KNOWN_CATEGORIES.has(getKitCategory(kit)));
    return KIT_FAMILIES.map((family) => {
        const known = family.categories.flatMap((category) => kits.filter((kit) => getKitCategory(kit) === category));
        return { ...family, kits: family.id === CATCH_ALL_FAMILY ? [...known, ...unknown] : known };
    });
}
