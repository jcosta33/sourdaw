/**
 * A hidden canvas in the document, for drawing text off screen.
 *
 * Chromium applies the page's `-webkit-font-smoothing` only to a canvas that is
 * in the document: text drawn on a detached or offscreen canvas comes out
 * heavier than page text. The caller releases it with `canvas.remove()`.
 */
export function createAttachedCanvas(): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.style.display = 'none';
    canvas.setAttribute('aria-hidden', 'true');
    document.body.append(canvas);
    return canvas;
}
