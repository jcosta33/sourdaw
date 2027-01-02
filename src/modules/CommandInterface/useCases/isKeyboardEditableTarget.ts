import { isHtmlElement, isHtmlInputElement, isHtmlTextAreaElement } from '#/utils/UI/domRealm';

/**
 * Focus classifier for surfaces that consume typed characters: text fields and
 * contenteditable. A canvas editor is deliberately not one; it claims the keys
 * it handles with `preventDefault` instead of taking the whole keyboard.
 */
export function isKeyboardEditableTarget(target: Element | null): boolean {
    return (
        isHtmlInputElement(target) ||
        isHtmlTextAreaElement(target) ||
        (isHtmlElement(target) && target.isContentEditable === true)
    );
}
