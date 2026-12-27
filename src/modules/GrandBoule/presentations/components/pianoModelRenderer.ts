import {
    createKeyAnimations,
    isBlackKey,
    LOWEST_MIDI,
    NUM_KEYS,
    pianoLayout,
    type KeyAnim,
    type PianoLayout,
} from './pianoModelGeometry';

type Rgb = readonly [number, number, number];
type Rgba = readonly [number, number, number, number];
type Quad = { x: number; y: number; w: number; h: number };
type Line = { x1: number; y: number; x2: number };

const BODY_COLOR: Rgb = [0.102, 0.102, 0.102]; // #1a1a1a
const AMBER: Rgb = [0.984, 0.749, 0.141]; // #fbbf24
const GOLD_DIM: Rgb = [0.6, 0.55, 0.35];
const STRING_REST: Rgb = [0.35, 0.33, 0.25];
const WHITE_KEY: Rgb = [0.95, 0.93, 0.9];
const WHITE_KEY_PRESSED: Rgb = [0.88, 0.82, 0.7];
const BLACK_KEY: Rgb = [0.08, 0.08, 0.08];
const BLACK_KEY_PRESSED: Rgb = [0.18, 0.15, 0.1];
const DAMPER_COLOR: Rgb = [0.55, 0.2, 0.15];
const DAMPER_LIFTED: Rgb = [0.7, 0.35, 0.25];
const LID_COLOR: Rgba = [0.12, 0.12, 0.12, 0.65];
const RIM_COLOR: Rgba = [0.22, 0.2, 0.18, 1];

const VERT_SRC = `#version 300 es
precision mediump float;
in vec2 a_pos;
in vec4 a_color;
out vec4 v_color;
uniform vec2 u_res;
void main() {
    // Map pixel coords to clip space.
    vec2 clip = (a_pos / u_res) * 2.0 - 1.0;
    clip.y = -clip.y; // flip Y so 0 is top
    gl_Position = vec4(clip, 0.0, 1.0);
    v_color = a_color;
}
`;

const FRAG_SRC = `#version 300 es
precision mediump float;
in vec4 v_color;
out vec4 fragColor;
void main() {
    fragColor = v_color;
}
`;

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | null {
    const s = gl.createShader(type);
    if (s === null) {
        return null;
    }
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        gl.deleteShader(s);
        return null;
    }
    return s;
}

function isMissing(value: unknown): value is null {
    return value === null;
}

function buildProgram(gl: WebGL2RenderingContext): WebGLProgram | null {
    const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    if (vs === null || fs === null) {
        return null;
    }
    const prog = gl.createProgram();
    if (isMissing(prog)) {
        return null;
    }
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        gl.deleteProgram(prog);
        return null;
    }
    return prog;
}

function rgba(color: Rgb, alpha: number): Rgba {
    return [color[0], color[1], color[2], alpha];
}

function mixColor(from: Rgb, to: Rgb, mix: number): Rgb {
    return [from[0] + (to[0] - from[0]) * mix, from[1] + (to[1] - from[1]) * mix, from[2] + (to[2] - from[2]) * mix];
}

/** Push a quad (two triangles) into the vertex buffer. */
function pushQuad(buf: number[], box: Quad, color: Rgba): void {
    // Each vertex: x, y, r, g, b, a  (6 floats)
    const x2 = box.x + box.w;
    const y2 = box.y + box.h;
    const [r, g, b, a] = color;
    // Triangle 1
    buf.push(box.x, box.y, r, g, b, a);
    buf.push(x2, box.y, r, g, b, a);
    buf.push(box.x, y2, r, g, b, a);
    // Triangle 2
    buf.push(x2, box.y, r, g, b, a);
    buf.push(x2, y2, r, g, b, a);
    buf.push(box.x, y2, r, g, b, a);
}

/** Push a skewed quad for fake perspective (top edge narrower). */
function pushSkewQuad(buf: number[], box: Quad, skew: number, color: Rgba): void {
    const x2 = box.x + box.w;
    const y2 = box.y + box.h;
    const tx1 = box.x + skew;
    const tx2 = x2 - skew;
    const [r, g, b, a] = color;
    // Triangle 1: top-left, top-right, bottom-left
    buf.push(tx1, box.y, r, g, b, a);
    buf.push(tx2, box.y, r, g, b, a);
    buf.push(box.x, y2, r, g, b, a);
    // Triangle 2: top-right, bottom-right, bottom-left
    buf.push(tx2, box.y, r, g, b, a);
    buf.push(x2, y2, r, g, b, a);
    buf.push(box.x, y2, r, g, b, a);
}

/** Push a thin horizontal line as a 1px-high quad. */
function pushLine(buf: number[], line: Line, color: Rgba): void {
    pushQuad(buf, { x: line.x1, y: line.y, w: line.x2 - line.x1, h: 1.2 }, color);
}

type FrameInputs = {
    activeNotes: ReadonlyMap<number, number>;
    sustainPedal: number;
    lidPosition: number;
};

type PianoSceneRefs = {
    activeNotes: { current: ReadonlyMap<number, number> };
    sustainPedal: { current: number };
    lidPosition: { current: number };
};

type SceneState = {
    anims: KeyAnim[];
    previousNotes: ReadonlyMap<number, number>;
    vertexScratch: number[];
    uploadBuffer: Float32Array | null;
};

type Pipeline = {
    program: WebGLProgram;
    uRes: WebGLUniformLocation | null;
    vao: WebGLVertexArrayObject | null;
    vbo: WebGLBuffer | null;
};

type ActiveRenderer = {
    gl: WebGL2RenderingContext;
    canvas: HTMLCanvasElement;
    pipeline: Pipeline;
    state: SceneState;
};

export type PianoRenderer = {
    render: () => void;
    dispose: () => void;
};

function advanceKeyAnim(anim: KeyAnim, velocity: number | undefined, sustainPedal: number, wasHeld: boolean): void {
    const isHeld = velocity !== undefined;
    // Hammer: snap up on new note-on, decay back
    if (velocity !== undefined && !wasHeld) {
        anim.hammerT = 1.0;
        anim.hammerVel = velocity;
    }
    anim.hammerT = Math.max(0, anim.hammerT - 0.06);

    // Key depression
    const targetDepress = isHeld ? 1.0 : 0.0;
    anim.keyDepress += (targetDepress - anim.keyDepress) * 0.25;

    // Damper: lifted when note held OR sustain pedal engaged
    const targetDamper = isHeld || sustainPedal > 0.3 ? 1.0 : 0.0;
    anim.damperLift += (targetDamper - anim.damperLift) * 0.15;

    // String vibration: energised while held or damper up
    if (velocity !== undefined) {
        anim.stringVib = Math.max(anim.stringVib, velocity * 0.8);
    }
    anim.stringVib *= anim.damperLift > 0.3 ? 0.998 : 0.96;
    if (anim.stringVib < 0.005) {
        anim.stringVib = 0;
    }
}

function updateAnimations(state: SceneState, inputs: FrameInputs): void {
    for (const [i, anim] of state.anims.entries()) {
        const midi = LOWEST_MIDI + i;
        advanceKeyAnim(anim, inputs.activeNotes.get(midi), inputs.sustainPedal, state.previousNotes.has(midi));
    }
    state.previousNotes = inputs.activeNotes;
}

function drawStrings(buf: number[], layout: PianoLayout, anims: KeyAnim[]): void {
    for (const [i, anim] of anims.entries()) {
        const t = i / (NUM_KEYS - 1);
        const y = layout.stringAreaY + t * layout.stringAreaH;
        if (anim.stringVib > 0.01) {
            const mix = Math.min(1, anim.stringVib);
            const color = mixColor(STRING_REST, AMBER, mix);
            pushLine(buf, { x1: layout.strX, y, x2: layout.strX + layout.strW }, rgba(color, 0.5 + mix * 0.5));
        } else {
            pushLine(buf, { x1: layout.strX, y, x2: layout.strX + layout.strW }, rgba(STRING_REST, 0.2));
        }
    }
}

function drawDampers(buf: number[], layout: PianoLayout, anims: KeyAnim[]): void {
    let whiteIdx = 0;
    for (const [i, anim] of anims.entries()) {
        const midi = LOWEST_MIDI + i;
        const black = isBlackKey(midi);
        const dw = black ? layout.whiteW * 0.6 : layout.whiteW * 0.85;
        let dx: number;
        if (black) {
            dx = layout.strX + (whiteIdx - 0.5) * layout.whiteW + (layout.whiteW - dw) * 0.5;
        } else {
            dx = layout.strX + whiteIdx * layout.whiteW + (layout.whiteW - dw) * 0.5;
        }
        const lift = anim.damperLift * layout.damperH * 1.2;
        const color = mixColor(DAMPER_COLOR, DAMPER_LIFTED, anim.damperLift);
        pushQuad(buf, { x: dx, y: layout.damperY - lift, w: dw, h: layout.damperH }, rgba(color, 0.85));
        if (!black) {
            whiteIdx += 1;
        }
    }
}

function drawHammers(buf: number[], layout: PianoLayout, anims: KeyAnim[]): void {
    let whiteIdx = 0;
    for (const [i, anim] of anims.entries()) {
        const midi = LOWEST_MIDI + i;
        const black = isBlackKey(midi);
        const hw = black ? layout.whiteW * 0.5 : layout.whiteW * 0.7;
        let hx: number;
        if (black) {
            hx = layout.strX + (whiteIdx - 0.5) * layout.whiteW + (layout.whiteW - hw) * 0.5;
        } else {
            hx = layout.strX + whiteIdx * layout.whiteW + (layout.whiteW - hw) * 0.5;
        }
        const throw_ = anim.hammerT * anim.hammerVel * layout.hammerH * 1.8;
        const intensity = anim.hammerT * anim.hammerVel;
        const color = mixColor(GOLD_DIM, AMBER, intensity);
        pushQuad(buf, { x: hx, y: layout.hammerY - throw_, w: hw, h: layout.hammerH * 0.4 }, rgba(color, 0.9));
        if (!black) {
            whiteIdx += 1;
        }
    }
}

function drawWhiteKeys(buf: number[], layout: PianoLayout, anims: KeyAnim[]): void {
    let whiteIdx = 0;
    for (const [i, anim] of anims.entries()) {
        const midi = LOWEST_MIDI + i;
        if (isBlackKey(midi)) {
            continue;
        }
        const kx = layout.strX + whiteIdx * layout.whiteW;
        const depress = anim.keyDepress * 3;
        const color = mixColor(WHITE_KEY, WHITE_KEY_PRESSED, anim.keyDepress);
        pushQuad(
            buf,
            { x: kx + 0.5, y: layout.keyAreaY + depress, w: layout.whiteW - 1, h: layout.keyAreaH - depress },
            rgba(color, 1)
        );
        whiteIdx += 1;
    }
}

function drawBlackKeys(buf: number[], layout: PianoLayout, anims: KeyAnim[]): void {
    let whiteIdx = 0;
    for (const [i, anim] of anims.entries()) {
        const midi = LOWEST_MIDI + i;
        if (!isBlackKey(midi)) {
            whiteIdx += 1;
            continue;
        }
        const bkW = layout.whiteW * 0.65;
        const bkx = layout.strX + (whiteIdx - 0.5) * layout.whiteW + (layout.whiteW - bkW) * 0.5;
        const bkH = layout.keyAreaH * 0.62;
        const depress = anim.keyDepress * 2;
        const color = mixColor(BLACK_KEY, BLACK_KEY_PRESSED, anim.keyDepress);
        pushQuad(buf, { x: bkx, y: layout.keyAreaY + depress, w: bkW, h: bkH - depress }, rgba(color, 1));
    }
}

function drawLid(buf: number[], layout: PianoLayout, lidPosition: number): void {
    if (lidPosition < 0.98) {
        const lidH = layout.bodyH * 0.55 * (1 - lidPosition);
        const [lr, lg, lb, la] = LID_COLOR;
        const lidAlpha = la * (1 - lidPosition * 0.6);
        pushSkewQuad(buf, { x: layout.bodyX + 2, y: layout.bodyY, w: layout.bodyW - 4, h: lidH }, layout.skew * 0.8, [
            lr,
            lg,
            lb,
            lidAlpha,
        ]);
    }
}

function drawRim(buf: number[], layout: PianoLayout): void {
    const rimW = 2;
    pushSkewQuad(buf, { x: layout.bodyX, y: layout.bodyY, w: layout.bodyW, h: rimW }, layout.skew, RIM_COLOR);
    pushQuad(buf, { x: layout.bodyX, y: layout.bodyY + layout.bodyH - rimW, w: layout.bodyW, h: rimW }, RIM_COLOR);
    pushQuad(buf, { x: layout.bodyX, y: layout.bodyY, w: rimW, h: layout.bodyH }, RIM_COLOR);
    pushQuad(buf, { x: layout.bodyX + layout.bodyW - rimW, y: layout.bodyY, w: rimW, h: layout.bodyH }, RIM_COLOR);
}

function drawScene(buf: number[], layout: PianoLayout, state: SceneState, lidPosition: number): void {
    // Piano body (skewed trapezoid)
    pushSkewQuad(
        buf,
        { x: layout.bodyX, y: layout.bodyY, w: layout.bodyW, h: layout.bodyH },
        layout.skew,
        rgba(BODY_COLOR, 1)
    );
    drawStrings(buf, layout, state.anims);
    drawDampers(buf, layout, state.anims);
    drawHammers(buf, layout, state.anims);
    drawWhiteKeys(buf, layout, state.anims);
    drawBlackKeys(buf, layout, state.anims);
    drawLid(buf, layout, lidPosition);
    drawRim(buf, layout);
}

function uploadAndDraw(gl: WebGL2RenderingContext, vbo: WebGLBuffer | null, state: SceneState, buf: number[]): void {
    // Grow the typed-array upload buffer on demand and copy from the reused
    // scratch array. After a couple of frames the capacity matches the
    // steady-state vertex count and no further allocation happens.
    const vertexCount = buf.length;
    let upload = state.uploadBuffer;
    if (upload === null || upload.length < vertexCount) {
        upload = new Float32Array(vertexCount);
        state.uploadBuffer = upload;
    }
    for (let i = 0; i < vertexCount; i += 1) {
        upload[i] = buf[i] ?? 0;
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, upload.subarray(0, vertexCount), gl.DYNAMIC_DRAW);
    gl.drawArrays(gl.TRIANGLES, 0, vertexCount / 6);
}

function drawFrame(renderer: ActiveRenderer, inputs: FrameInputs): void {
    const { gl, canvas, pipeline, state } = renderer;
    const width = canvas.width;
    const height = canvas.height;
    gl.viewport(0, 0, width, height);
    gl.uniform2f(pipeline.uRes, width, height);
    gl.clearColor(0.07, 0.07, 0.07, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    updateAnimations(state, inputs);
    const layout = pianoLayout(width, height);

    const buf = state.vertexScratch;
    buf.length = 0;
    drawScene(buf, layout, state, inputs.lidPosition);
    uploadAndDraw(gl, pipeline.vbo, state, buf);
}

function createPipeline(gl: WebGL2RenderingContext): Pipeline | null {
    const program = buildProgram(gl);
    if (program === null) {
        return null;
    }

    gl.useProgram(program);
    const aPos = gl.getAttribLocation(program, 'a_pos');
    const aColor = gl.getAttribLocation(program, 'a_color');
    const uRes = gl.getUniformLocation(program, 'u_res');

    const vao = gl.createVertexArray();
    const vbo = gl.createBuffer();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);

    const stride = 6 * 4; // 6 floats, 4 bytes each
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(aColor);
    gl.vertexAttribPointer(aColor, 4, gl.FLOAT, false, stride, 2 * 4);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    return { program, uRes, vao, vbo };
}

export function createPianoRenderer(
    gl: WebGL2RenderingContext,
    canvas: HTMLCanvasElement,
    refs: PianoSceneRefs
): PianoRenderer | null {
    const pipeline = createPipeline(gl);
    if (pipeline === null) {
        return null;
    }
    const state: SceneState = {
        anims: createKeyAnimations(),
        previousNotes: new Map(),
        vertexScratch: [],
        uploadBuffer: null,
    };
    const renderer: ActiveRenderer = { gl, canvas, pipeline, state };
    return {
        render: (): void => {
            drawFrame(renderer, {
                activeNotes: refs.activeNotes.current,
                sustainPedal: refs.sustainPedal.current,
                lidPosition: refs.lidPosition.current,
            });
        },
        dispose: (): void => {
            gl.deleteBuffer(pipeline.vbo);
            gl.deleteVertexArray(pipeline.vao);
            gl.deleteProgram(pipeline.program);
        },
    };
}
