import { describe, expect, it, vi } from 'vitest';

import { createCrustFaderDrag, FINE_DRAG_SHARE, PLAIN_DRAG_SHARE, relativeDrag } from '../crustFaderDrag';

const RANGE = { min: 0, max: 18, step: 0.1 };

/** A drag that started at 100px on 6 dB, on a travel of 180px. */
const dragFromSix = (share: number) => relativeDrag({ x: 100, value: 6 }, 180, RANGE, share);

function writer() {
    return {
        acquire: vi.fn(() => 7),
        isCurrent: vi.fn(() => true),
        set: vi.fn(),
        cancel: vi.fn(),
    };
}

describe('createCrustFaderDrag', () => {
    it('opens one gesture, previews each value and writes the last once', () => {
        const drag = createCrustFaderDrag();
        const to = writer();

        drag.preview(2, to);
        drag.preview(3, to);
        drag.commit(3, to);
        drag.commit(3, to);

        expect(to.acquire).toHaveBeenCalledTimes(1);
        expect(to.set.mock.calls).toEqual([
            [2, true],
            [3, true],
            [3, false],
        ]);
    });

    it('writes nothing for a commit with no preview', () => {
        const drag = createCrustFaderDrag();
        const to = writer();

        drag.commit(3, to);

        expect(to.set).not.toHaveBeenCalled();
    });

    it('cancels once, then ignores the slider until the next press or key', () => {
        const drag = createCrustFaderDrag();
        const to = writer();
        drag.preview(2, to);

        drag.cancel();
        drag.cancel();
        drag.preview(4, to);
        drag.commit(4, to);

        expect(to.cancel).toHaveBeenCalledTimes(1);
        expect(to.set.mock.calls).toEqual([[2, true]]);

        drag.restart();
        drag.preview(5, to);
        expect(to.set).toHaveBeenLastCalledWith(5, true);
    });

    it('writes nothing once the gesture was refused or overtaken', () => {
        const drag = createCrustFaderDrag();
        const to = writer();
        drag.preview(2, to);
        to.isCurrent.mockReturnValue(false);

        drag.commit(2, to);

        expect(to.set.mock.calls).toEqual([[2, true]]);
        expect(to.cancel).toHaveBeenCalledTimes(1);
    });

    it('writes nothing, and cancels nothing, for a gesture refused as it opens', () => {
        const drag = createCrustFaderDrag();
        const to = writer();
        to.isCurrent.mockReturnValue(false);

        drag.preview(2, to);
        drag.commit(2, to);
        drag.cancel();

        expect(to.set).not.toHaveBeenCalled();
        expect(to.cancel).not.toHaveBeenCalled();

        // Nothing was marked cancelled, so the same drag goes through once the earlier write has applied.
        to.isCurrent.mockReturnValue(true);
        drag.preview(3, to);
        expect(to.set).toHaveBeenCalledExactlyOnceWith(3, true);
    });

    it.each([
        // 100px of a 180px travel is 10 dB, and a tenth of that finely.
        ['the whole way', PLAIN_DRAG_SHARE, 16],
        ['a tenth as far', FINE_DRAG_SHARE, 7],
    ])('moves a relative drag %s from where the level was, and writes it once on release', (_, share, level) => {
        const drag = createCrustFaderDrag();
        const to = writer();
        drag.press(1, dragFromSix(share));

        drag.moveRelative(1, 200, RANGE, to);
        drag.release(1, to);

        expect(to.set.mock.calls).toEqual([
            [level, true],
            [level, false],
        ]);
    });

    it('ignores another pointer and a press that has not moved the level', () => {
        const drag = createCrustFaderDrag();
        const to = writer();
        drag.press(1, dragFromSix(FINE_DRAG_SHARE));

        drag.moveRelative(2, 200, RANGE, to);
        drag.moveRelative(1, 101, RANGE, to);
        drag.release(1, to);

        expect(to.acquire).not.toHaveBeenCalled();
        expect(to.set).not.toHaveBeenCalled();
    });

    it.each([
        ['the pointer is lost', (drag: ReturnType<typeof createCrustFaderDrag>) => drag.loseSliding(1)],
        ['the window loses focus', (drag: ReturnType<typeof createCrustFaderDrag>) => drag.cancel()],
    ])('ends a press that had not moved when %s', (_, end) => {
        const drag = createCrustFaderDrag();
        const to = writer();
        drag.press(1, dragFromSix(PLAIN_DRAG_SHARE));

        end(drag);
        // A mouse keeps its pointer id, so a later hover arrives as this pointer.
        drag.moveRelative(1, 200, RANGE, to);
        drag.release(1, to);

        expect(to.set).not.toHaveBeenCalled();
    });

    it.each([
        ['the pointer is lost', (drag: ReturnType<typeof createCrustFaderDrag>) => drag.loseSliding(1)],
        ['the window loses focus', (drag: ReturnType<typeof createCrustFaderDrag>) => drag.cancel()],
    ])('ignores the slider for a cap press that had not moved when %s, until the next press', (_, end) => {
        const drag = createCrustFaderDrag();
        const to = writer();
        drag.press(1, null);

        end(drag);
        // The slider goes on reporting a button still held.
        drag.preview(4, to);
        drag.commit(4, to);

        expect(to.acquire).not.toHaveBeenCalled();
        expect(to.set).not.toHaveBeenCalled();

        drag.restart();
        drag.press(1, null);
        drag.preview(5, to);
        expect(to.set).toHaveBeenCalledExactlyOnceWith(5, true);
    });

    it('leaves a stored level between steps alone for a pointer that has not travelled', () => {
        const drag = createCrustFaderDrag();
        const to = writer();
        drag.press(1, relativeDrag({ x: 100, value: 6.25 }, 180, RANGE, PLAIN_DRAG_SHARE));

        drag.moveRelative(1, 100, RANGE, to);
        drag.release(1, to);

        expect(to.set).not.toHaveBeenCalled();
    });

    it('cancels for a pointer lost before its release, and not after', () => {
        const lost = createCrustFaderDrag();
        const released = createCrustFaderDrag();
        const lostWriter = writer();
        const releasedWriter = writer();
        lost.press(1, null);
        lost.preview(2, lostWriter);
        released.press(1, null);
        released.preview(2, releasedWriter);
        released.release(1, releasedWriter);

        lost.loseSliding(1);
        released.loseSliding(1);

        expect(lostWriter.cancel).toHaveBeenCalledTimes(1);
        expect(releasedWriter.cancel).not.toHaveBeenCalled();
    });
});
