/** Photo looks. The recipes come from CSSgram (MIT, see vendor/LICENSE-cssgram), applied here to
 *  pixels because Safari can't use CSS filters on a canvas.
 *  `layers` are blended over the photo in order, then `filters` run on the result. */
const flat = (blend, colour, opacity) => ({ blend, opacity, stops: [[0, colour]] });
const round = (blend, stops, opacity, centre = 0.5) => ({ blend, stops, opacity, centre });

export const LOOKS = {
  vivid: { label: "Vivid", source: "clarendon", layers: [flat("overlay", "rgba(127,187,227,.2)")], filters: [["contrast", 1.2], ["saturate", 1.35]] },
  punchy: { label: "Punchy", source: "lofi", layers: [round("multiply", [[0.7, "rgba(34,34,34,0)"], [1.5, "#222"]])], filters: [["saturate", 1.1], ["contrast", 1.5]] },
  spotlight: { label: "Spotlight", source: "mayfair", layers: [round("overlay", [[0, "rgba(255,255,255,.8)"], [0.3, "rgba(255,200,200,.6)"], [0.6, "#111"]], 0.4, 0.4)], filters: [["contrast", 1.1], ["saturate", 1.1]] },
  golden: { label: "Warm", source: "rise", layers: [round("multiply", [[0.55, "rgba(236,205,169,.15)"], [1, "rgba(50,30,7,.4)"]]), round("overlay", [[0, "rgba(232,197,152,.8)"], [0.9, "rgba(232,197,152,0)"]], 0.6)], filters: [["brightness", 1.05], ["sepia", 0.2], ["contrast", 0.9], ["saturate", 0.9]] },
  sunset: { label: "Sunset", source: "nashville", layers: [flat("darken", "rgba(247,176,153,.56)"), flat("lighten", "rgba(0,70,150,.4)")], filters: [["sepia", 0.2], ["contrast", 1.2], ["brightness", 1.05], ["saturate", 1.2]] },
  cool: { label: "Cool", source: "hudson", layers: [round("multiply", [[0.5, "#a6b1ff"], [1, "#342134"]], 0.5)], filters: [["brightness", 1.2], ["contrast", 0.9], ["saturate", 1.1]] },
  soft: { label: "Soft", source: "stinson", layers: [flat("soft-light", "rgba(240,149,128,.2)")], filters: [["contrast", 0.75], ["saturate", 0.85], ["brightness", 1.15]] },
  faded: { label: "Faded", source: "reyes", layers: [flat("soft-light", "#efcdad", 0.5)], filters: [["sepia", 0.22], ["brightness", 1.1], ["contrast", 0.85], ["saturate", 0.75]] },
  pink: { label: "Pink retro", source: "_1977", layers: [flat("screen", "rgba(243,106,188,.3)")], filters: [["contrast", 1.1], ["brightness", 1.1], ["saturate", 1.3]] },
  old: { label: "Old photo", source: "earlybird", layers: [round("overlay", [[0.2, "#d0ba8e"], [0.85, "#360309"], [1, "#1d0210"]])], filters: [["contrast", 0.9], ["sepia", 0.2]] },
  mono: { label: "Black & white", source: "inkwell", layers: [], filters: [["sepia", 0.3], ["contrast", 1.1], ["brightness", 1.1], ["grayscale", 1]] },
  silver: { label: "Silver", source: "moon", layers: [flat("soft-light", "#a0a0a0"), flat("lighten", "#383838")], filters: [["grayscale", 1], ["contrast", 1.1], ["brightness", 1.1]] },
};

/** Each filter as [r, g, b, offset] rows, from the CSS filter specification. */
function matrix([name, amount]) {
  const grey = [0.2126, 0.7152, 0.0722], tone = [[0.393, 0.769, 0.189], [0.349, 0.686, 0.168], [0.272, 0.534, 0.131]];
  const blend = (target, keep) => target.map((row, r) => [...row.map((value, c) => value * (1 - keep) + (r === c ? keep : 0)), 0]);
  if (name === "saturate") return blend([[0.213, 0.715, 0.072], [0.213, 0.715, 0.072], [0.213, 0.715, 0.072]], amount);
  if (name === "grayscale") return blend([grey, grey, grey], 1 - amount);
  if (name === "sepia") return blend(tone, 1 - amount);
  const offset = name === "contrast" ? 127.5 * (1 - amount) : 0;
  return [[amount, 0, 0, offset], [0, amount, 0, offset], [0, 0, amount, offset]];
}

function paint(context, { blend, stops, opacity = 1, centre = 0.5 }, width, height) {
  if (stops.length === 1) {
    context.fillStyle = stops[0][1];
  } else {
    const x = width * centre, y = height * centre;
    const end = Math.max(1, stops.at(-1)[0]); // CSS allows stops beyond the farthest corner
    const gradient = context.createRadialGradient(x, y, 0, x, y, Math.hypot(Math.max(x, width - x), Math.max(y, height - y)) * end);
    for (const [at, colour] of stops) gradient.addColorStop(at / end, colour);
    context.fillStyle = gradient;
  }
  context.globalCompositeOperation = blend;
  context.globalAlpha = opacity;
  context.fillRect(0, 0, width, height);
}

/** Apply a look to a canvas in place, in strips so that big photos need little extra memory. */
export function applyLook(canvas, key, strength = 1) {
  const look = LOOKS[key];
  if (!look || !strength) return canvas;
  const { width, height } = canvas;
  const target = canvas.getContext("2d");
  const matrices = look.filters.map(matrix);
  const rows = Math.min(256, height);
  const strip = Object.assign(document.createElement("canvas"), { width, height: rows });
  const context = strip.getContext("2d", { willReadFrequently: true });
  for (let top = 0; top < height; top += rows) {
    const tall = Math.min(rows, height - top);
    const original = target.getImageData(0, top, width, tall);
    const solid = new ImageData(new Uint8ClampedArray(original.data), width, tall);
    for (let i = 3; i < solid.data.length; i += 4) solid.data[i] = 255; // transparency is put back below
    context.putImageData(solid, 0, 0);
    context.save();
    context.translate(0, -top);
    for (const layer of look.layers) paint(context, layer, width, height);
    context.restore();

    const { data } = context.getImageData(0, 0, width, tall), result = original.data;
    for (let i = 0; i < data.length; i += 4) {
      let r = data[i], g = data[i + 1], b = data[i + 2];
      for (const [x, y, z] of matrices) {
        const red = x[0] * r + x[1] * g + x[2] * b + x[3];
        const green = y[0] * r + y[1] * g + y[2] * b + y[3];
        const blue = z[0] * r + z[1] * g + z[2] * b + z[3];
        r = red < 0 ? 0 : red > 255 ? 255 : red;
        g = green < 0 ? 0 : green > 255 ? 255 : green;
        b = blue < 0 ? 0 : blue > 255 ? 255 : blue;
      }
      result[i] += (r - result[i]) * strength;
      result[i + 1] += (g - result[i + 1]) * strength;
      result[i + 2] += (b - result[i + 2]) * strength;
    }
    target.putImageData(original, 0, top);
  }
  return canvas;
}
