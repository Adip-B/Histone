// Puts a grid of characters on a canvas.
//
// The graphics chip looks up which character belongs to each pixel, so that a new picture
// takes one small list and one command, however many characters are different. Copying them
// one by one kept the browser's graphics process busier than everything else in Histone.

const CORNERS = `#version 300 es
void main() {
  // One triangle that is larger than the canvas.
  gl_Position = vec4(gl_VertexID == 1 ? 3 : -1, gl_VertexID == 2 ? 3 : -1, 0, 1);
}`;
const PIXEL = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
uniform usampler2D cells;
uniform sampler2D atlas;
uniform ivec2 cell;
uniform int glyphs;
uniform int height;
out vec4 color;
void main() {
  ivec2 pixel = ivec2(int(gl_FragCoord.x), height - 1 - int(gl_FragCoord.y));
  int what = int(texelFetch(cells, pixel / cell, 0).r) - 1;
  color = what < 0
    ? vec4(0)
    : texelFetch(atlas, ivec2(what % glyphs, what / glyphs) * cell + pixel % cell, 0);
}`;

/**
 * `print` shows `cells`, a list with the number of a character + 1 for each place, or 0.
 * `atlas` has them all: { canvas, cell: [width, height], glyphs }, with `glyphs` in a row.
 * After `close`, it can't be used again.
 */
export function createPrinter(element) {
  const gl = element.getContext('webgl2', {
    antialias: false,
    depth: false,
    stencil: false,
    powerPreference: 'low-power',
  });
  if (!gl) return createPlainPrinter(element);

  let places = null; // Where the program takes its numbers from
  let size = ''; // Of the list on the graphics chip
  let loaded = null; // The atlas that is there
  let last = null; // To show it again, if the chip had to forget it

  function setUp() {
    const program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, CORNERS], [gl.FRAGMENT_SHADER, PIXEL]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    gl.useProgram(program);
    places = Object.fromEntries(
      ['cells', 'atlas', 'cell', 'glyphs', 'height'].map((name) => [name, gl.getUniformLocation(program, name)]),
    );
    for (const unit of [0, 1]) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
      for (const side of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) {
        gl.texParameteri(gl.TEXTURE_2D, side, gl.NEAREST);
      }
      for (const side of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) {
        gl.texParameteri(gl.TEXTURE_2D, side, gl.CLAMP_TO_EDGE);
      }
    }
    gl.uniform1i(places.cells, 0);
    gl.uniform1i(places.atlas, 1);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 2);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    size = '';
    loaded = null;
  }

  function print(cells, columns, lines, atlas) {
    last = [cells, columns, lines, atlas];
    if (gl.isContextLost()) return;
    if (!places) setUp();
    if (loaded !== atlas) {
      gl.activeTexture(gl.TEXTURE1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, atlas.canvas);
      gl.uniform2i(places.cell, ...atlas.cell);
      gl.uniform1i(places.glyphs, atlas.glyphs);
      loaded = atlas;
    }
    gl.activeTexture(gl.TEXTURE0);
    if (size === `${columns} ${lines}`) {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, columns, lines, gl.RED_INTEGER, gl.UNSIGNED_SHORT, cells);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16UI, columns, lines, 0, gl.RED_INTEGER, gl.UNSIGNED_SHORT, cells);
      size = `${columns} ${lines}`;
      gl.viewport(0, 0, element.width, element.height);
      gl.uniform1i(places.height, element.height);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  const onLost = (event) => {
    event.preventDefault(); // Asks for it back
    places = null;
  };
  const onRestored = () => last && print(...last);
  element.addEventListener('webglcontextlost', onLost);
  element.addEventListener('webglcontextrestored', onRestored);

  /** Frees its memory. WebKit would keep a canvas that still has these listeners. */
  function close() {
    element.removeEventListener('webglcontextlost', onLost);
    element.removeEventListener('webglcontextrestored', onRestored);
    last = loaded = null;
    element.width = element.height = 1;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }

  return { print, close };
}

/** For when the graphics chip can't be used. */
function createPlainPrinter(element) {
  const context = element.getContext('2d');
  function print(cells, columns, lines, { canvas, cell: [width, height], glyphs }) {
    context.clearRect(0, 0, element.width, element.height);
    cells.forEach((cell, at) => {
      if (!cell) return;
      const left = ((cell - 1) % glyphs) * width;
      const top = Math.floor((cell - 1) / glyphs) * height;
      const x = (at % columns) * width;
      const y = Math.floor(at / columns) * height;
      context.drawImage(canvas, left, top, width, height, x, y, width, height);
    });
  }
  function close() {
    element.width = element.height = 1;
  }
  return { print, close };
}
