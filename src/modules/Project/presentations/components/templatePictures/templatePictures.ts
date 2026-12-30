import { DEMO_PICTURES } from './demoPictures';
import { STARTER_PICTURES } from './starterPictures';
import { type TemplatePicture } from './templatePictureLanes';

export const TEMPLATE_PICTURES: Readonly<Record<string, TemplatePicture>> = { ...STARTER_PICTURES, ...DEMO_PICTURES };

/** A template without tracks, such as the empty project, has none. */
export function getTemplatePicture(templateId: string): TemplatePicture | null {
    if (!Object.hasOwn(TEMPLATE_PICTURES, templateId)) {
        return null;
    }
    return TEMPLATE_PICTURES[templateId] ?? null;
}
