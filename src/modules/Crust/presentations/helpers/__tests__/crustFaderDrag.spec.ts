import { describe, expect, it, vi } from 'vitest';

import { createCrustFaderDrag, fineDrag } from '../crustFaderDrag';

const RANGE = { min: 0, max: 18, step: 0.1 };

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

    it('moves a fine drag a tenth as far as a plain one, and writes it once on release', () => {
        const drag = createCrustFaderDrag();
        const to = writer();
        drag.press(1, fineDrag(100, 6, 180, RANGE));

        // 100px of a 180px travel is 10 dB plainly, and 1 dB finely.
        drag.moveFine(1, 200, RANGE, to);
        drag.release(1, to);

        expect(to.set.mock.calls).toEqual([
            [7, true],
            [7, false],
        ]);
    });

    it('ignores another pointer and a press that has not moved the level', () => {
        const drag = createCrustFaderDrag();
        const to = writer();
        drag.press(1, fineDrag(100, 6, 180, RANGE));

        drag.moveFine(2, 200, RANGE, to);
        drag.moveFine(1, 101, RANGE, to);
        drag.release(1, to);

        expect(to.acquire).not.toHaveBeenCalled();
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
