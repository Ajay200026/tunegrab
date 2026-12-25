/** Small helpers for building the tool pages. */
export const choices = (name, legend, options, checked) => `<fieldset><legend>${legend}</legend>${options.map(([value, label]) =>
  `<label><input type="radio" name="${name}" value="${value}"${value === checked ? " checked" : ""}><span>${label}</span></label>`).join("")}</fieldset>`;

export const slider = (name, label, min, max, value, step = 1) =>
  `<label class="slider">${label}<input type="range" name="${name}" min="${min}" max="${max}" step="${step}" value="${value}"></label>`;

export function element(tag, properties = {}, ...children) {
  const node = Object.assign(document.createElement(tag), properties);
  node.append(...children);
  return node;
}

/** Call `work` at most once per frame. */
export function perFrame(work) {
  let waiting = false;
  return () => {
    if (waiting) return;
    waiting = true;
    requestAnimationFrame(() => { waiting = false; work(); });
  };
}
