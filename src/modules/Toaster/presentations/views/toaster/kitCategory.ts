/** How the factory kits' category tags read on a kit row. The saved tags stay as they are. */
const CATEGORY_LABELS: ReadonlyMap<string, string> = new Map([
    ['808', '808'],
    ['909', '909'],
    ['acoustic', 'Acoustic'],
    ['afrobeat', 'Afrobeat'],
    ['ambient', 'Ambient'],
    ['cinematic', 'Cinematic'],
    ['dnb', 'DnB'],
    ['edm', 'EDM'],
    ['fm', 'FM'],
    ['garage', 'Garage'],
    ['glitch', 'Glitch'],
    ['house', 'House'],
    ['industrial', 'Industrial'],
    ['init', 'Starter'],
    ['jazz', 'Jazz'],
    ['latin', 'Latin'],
    ['lofi', 'Lo-fi'],
    ['reggaeton', 'Reggaeton'],
    ['sp1200', 'SP-1200'],
    ['techno', 'Techno'],
    ['trap', 'Trap'],
    ['world', 'World'],
]);

export function getKitCategoryLabel(category: string): string {
    return CATEGORY_LABELS.get(category) ?? category.charAt(0).toUpperCase() + category.slice(1);
}
