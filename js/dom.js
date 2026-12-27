/*
 * Small helpers for building the page, and syntax highlighting.
 */

/*
 * Traces with more events than this are shown without syntax highlighting.
 */
const LONG_TRACE_LENGTH = 100000;

/*
 * How far outside the visible area rows are already highlighted, in pixels.
 */
const HIGHLIGHT_MARGIN = 300;

const $ = (id) => document.getElementById(id);

/*
 * The elements the page is built from. `div({ class: "x" }, child, ...)`
 * creates one; `null` children are skipped, and a function as a prop or a
 * child is re-run when a `van.state` it reads changes (see deps/van.js).
 */
const { button, code, div, p, span, table, tbody, td, th, thead, tr } = van.tags;

/*
 * Joins class names, leaving out the falsy ones.
 */
function classes(...names) {
  return names.filter(Boolean).join(" ");
}

/*
 * The bundled highlight-keywords plugin does
 * `classes.push("keyword-" + token.content)` to add a per-keyword
 * class — but for a keyword with a nested "inside" grammar (e.g.
 * "i32.const", whose "." is itself a nested punctuation token),
 * `token.content` at that point is already-stringified HTML, not
 * plain text. The embedded quote breaks out of the class="..."
 * attribute and leaks markup as visible text. Sanitize every class
 * name Prism generates as a defensive fix, rather than hand-editing
 * the vendored prism.js.
 */
Prism.hooks.add("wrap", (env) => {
  env.classes = env.classes.map((c) => c.replace(/[^\w-]/g, ""));
});

/*
 * Sets an element's text to a WAT instruction and syntax-highlights it
 * with Prism (see prism.js's bundled "wasm" language grammar). Safe to
 * call repeatedly on the same element — `language-wasm` is idempotent
 * and Prism.highlightElement always re-tokenizes from textContent.
 */
function highlightWasm(element, text) {
  setWasmText(element, text);
  if (!isLongTrace()) Prism.highlightElement(element);
  return element;
}

/*
 * The same, but only highlighting once the element is scrolled into view:
 * most rows of a trace never are. The text is there from the start, with
 * the same font, so nothing moves when the colors arrive.
 */
function highlightWasmWhenVisible(element, text) {
  setWasmText(element, text);
  if (!isLongTrace()) visibilityObserver.observe(element);
  return element;
}

function setWasmText(element, text) {
  element.textContent = text;
  element.classList.add("language-wasm");
}

function isLongTrace() {
  return trace.length > LONG_TRACE_LENGTH;
}

const visibilityObserver = new IntersectionObserver(
  (entries) => {
    entries.forEach(({ isIntersecting, target }) => {
      if (isIntersecting) highlightNow(target);
    });
  },
  // Slightly ahead of the visible area, so scrolling doesn't show it happen.
  { root: $("traceList"), rootMargin: `${HIGHLIGHT_MARGIN}px` },
);

function highlightNow(element) {
  visibilityObserver.unobserve(element);
  if (!element.querySelector(".token")) Prism.highlightElement(element);
}

/*
 * The details panel's instruction header shows a wast command's full
 * text (see `wastDisplayCmd`'s `full` mode), which can be a module
 * definition spanning hundreds of lines — far too big to render at the
 * header's normal size without dwarfing the rest of the panel. Scale it
 * down in tiers based on how much text there actually is; a plain
 * instruction never crosses these thresholds and keeps its normal size.
 */
function sizeInstructionText(element, text) {
  const lines = text.split("\n").length;

  element.classList.toggle(
    "is-long-instruction",
    lines > 3 || text.length > 160,
  );
  element.classList.toggle(
    "is-very-long-instruction",
    lines > 12 || text.length > 600,
  );
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}
