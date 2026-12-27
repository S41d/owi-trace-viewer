let trace = [];
let selected = 0;

/*
 * Indices (into `trace`) of block_start rows whose children are
 * currently collapsed/hidden.
 */
let collapsedBlocks = new Set();

/*
 * Per-block loop-iteration tab view: a block's fixpoint iterations are
 * rendered as a tab strip inside that block (see `renderLoopTabs`) when
 * the block's own toggle button is active, instead of the plain rows.
 */
let tabModeBlocks = new Set();

/*
 * Map of block_start trace index -> position of the iteration tab that's
 * open in that block, so it stays open while the selection is elsewhere.
 */
let activeLoopTabs = new Map();

/*
 * Map of trace index -> array of ancestor block_start indices,
 * rebuilt when a trace is loaded (see buildTree).
 */
let blockAncestors = {};

/*
 * Map of block_end trace index -> the index of the block_start it
 * closes, rebuilt when a trace is loaded (see buildTree). A
 * wast block_end's own `cmd` is always "" (see abstract_trace.ml), so
 * this is how we find out what block is actually ending.
 */
let blockEndStart = {};

/*
 * Map of block_start trace index -> indices of the widen events directly
 * inside that block, one per completed loop iteration. Rebuilt when a
 * trace is loaded (see buildTree).
 */
let blockWidens = {};

/*
 * Whether the value evolution table also lists values that never change.
 */
let showUnchangedValues = false;

/*
 * Traces with more events than this are shown without syntax highlighting.
 */
const LONG_TRACE_LENGTH = 100000;

/*
 * Longer lists of rows are split into groups of this size, which are only
 * laid out when in view (see `.row-group`).
 */
const ROW_GROUP_SIZE = 100;

/*
 * The trace as nested blocks (see buildTree). It only depends on the trace,
 * so it's built once, when one is loaded.
 */
let traceTree = [];

/*
 * Map of trace index -> its row, for the rows currently in the list.
 */
let rowsByIndex = new Map();

/*
 * Map of term name -> how that term was computed, `{ parts, operands }`
 * (see collectDefinitions), and the reverse: term name -> names of the
 * terms computed directly from it. Rebuilt when a trace is loaded.
 */
let termDefinitions = new Map();
let termUses = new Map();

/*
 * Map of term name -> trace indices of the steps that computed it (one per
 * iteration, inside a loop), and of the instructions that took it off the
 * stack. Both in trace order; rebuilt along with `termDefinitions`.
 */
let termProducers = new Map();
let termConsumers = new Map();

/* ------------------------------------------------------------------
 * Helpers
 * ------------------------------------------------------------------ */

const $ = (id) => document.getElementById(id);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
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
      if (!isIntersecting) return;
      visibilityObserver.unobserve(target);
      Prism.highlightElement(target);
    });
  },
  // Slightly ahead of the visible area, so scrolling doesn't show it happen.
  { root: $("traceList"), rootMargin: "300px" },
);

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

/*
 * Trace events come in two flavors (see abstract_trace.ml's `event`
 * variant): "wast" events are script-level commands (module
 * definitions, `assert_return`, `register`, ...) carrying `cmd` /
 * `test_res`; "wasm" events are individual instruction steps carrying
 * `instr` / `instr_id` / abstract state. Only wast events serialize a
 * `cmd` key (block_end's is just `""`), so its presence is the
 * discriminant.
 */
function isWastEvent(state) {
  return Object.hasOwn(state, "cmd");
}

/*
 * Whether a wast `cmd` is an assertion (`assert_return`, `assert_trap`,
 * ...) as opposed to a non-test command (a module definition, `register`,
 * a bare `invoke`, ...). Only assertions ever get a meaningful `test_res`
 * — see the comment on `assertOutcome` below.
 */
function isAssertCmd(cmd) {
  return typeof cmd === "string" && /^\(assert/.test(cmd.trim());
}

/*
 * Each state section is serialized in its own shape (see
 * `assoc_of_state` in abstract_trace.ml): `stack` / `call_stack` as a
 * JSON array, `locals` as a JSON object keyed by local index, and
 * `globals` as a single string holding OCaml's printed form of the map.
 * Normalizing all three into one array of `{ key, text, term }` entries —
 * `text` and `term` coming from `parseValue`, and `key` being the index a map spells out explicitly, or `null` when
 * position is the only identity — lets the rest of the rendering code
 * stay unaware of the difference. Object keys come out in ascending
 * index order, which JS guarantees for integer-like keys.
 */
function normalizeValues(values) {
  if (values === null || values === undefined) {
    return values;
  }

  if (typeof values === "string") {
    return parseValueMap(values);
  }

  // `locals` is index-keyed (see above), so its entries carry that key
  // the same way a parsed `globals` map does; `stack` / `call_stack`
  // are plain arrays with no identity beyond position.
  if (Array.isArray(values)) {
    return values.map((value) => ({ key: null, ...parseValue(value) }));
  }

  return Object.entries(values).map(([key, value]) => ({
    key,
    ...parseValue(value),
  }));
}

/*
 * Splits a printed value into its readable part and the name of the Codex
 * term behind it, which is also its name in the context:
 *
 *   "i32 <(B:18)> (value {0; 2})"  ->  text "i32 {0; 2}", term "B:18"
 *   "i32 (bin32 2) (value {2})"    ->  text "i32 {2}",    term null
 *
 * A constant's term is the constant itself, which the context doesn't list.
 * Values printed without their term ("i32 {0; 2}", as in older traces) are
 * kept as they are.
 */
function parseValue(printed) {
  const text = String(printed);
  const match = text.match(/^(\w+)\s+(<\(\w:\d+\)>|\(.*?\))\s+\(value\s+(.*)\)$/s);
  if (!match) return { text, term: null };

  const [, type, symbol, value] = match;
  return {
    text: `${type} ${value}`,
    term: symbol.match(/^<\((.*)\)>$/)?.[1] ?? null,
  };
}

/*
 * Parses a printed map — "{0 -> i32 ...; 1 -> i64 ...}", the form
 * `globals` arrives in — into its entries.
 *
 * Splitting can't just be `split(";")` / `split("->")`: a value is
 * itself a printed symbolic expression that can carry nested brackets
 * ("i32 {0}", "(i32.add {0} {1})"), so separators only count at bracket
 * depth 0.
 */
function parseValueMap(text) {
  const trimmed = text.trim();
  const body =
    trimmed.startsWith("{") && trimmed.endsWith("}")
      ? trimmed.slice(1, -1)
      : trimmed;

  if (body.trim() === "") return [];

  return splitTopLevel(body, ";").map((entry) => {
    const [key, value] = splitTopLevelOnce(entry, "->");

    // An entry that isn't a "key -> value" binding at all (an
    // unexpected printer format) is still worth showing verbatim.
    return value === null
      ? { key: null, ...parseValue(entry.trim()) }
      : { key: key.trim(), ...parseValue(value.trim()) };
  });
}

/*
 * Bracket nesting depth change at `char`, shared by the two splitters
 * below. Quoting isn't handled — printed values are bare symbolic
 * terms, never strings.
 */
function depthDelta(char) {
  if (char === "{" || char === "(" || char === "[") return 1;
  if (char === "}" || char === ")" || char === "]") return -1;
  return 0;
}

function splitTopLevel(text, separator) {
  const parts = [];
  let depth = 0;
  let start = 0;

  for (let i = 0; i < text.length; i++) {
    if (depth === 0 && text.startsWith(separator, i)) {
      parts.push(text.slice(start, i));
      i += separator.length - 1;
      start = i + 1;
      continue;
    }

    depth += depthDelta(text[i]);
  }

  parts.push(text.slice(start));
  return parts;
}

/*
 * Like `splitTopLevel`, but stops at the first separator and returns
 * `[before, after]` — or `[text, null]` when there is none, so callers
 * can tell "no separator" apart from "empty right-hand side".
 */
function splitTopLevelOnce(text, separator) {
  let depth = 0;

  for (let i = 0; i < text.length; i++) {
    if (depth === 0 && text.startsWith(separator, i)) {
      return [text.slice(0, i), text.slice(i + separator.length)];
    }

    depth += depthDelta(text[i]);
  }

  return [text, null];
}

/*
 * `jts` is serialized as a JSON object mapping each branch target's
 * label to the list of abstract states reached there (see
 * `json_of_jump_map`), rather than the {label, states} array the UI
 * expects. Wast events don't have a `jts` field at all.
 */
function normalizeJts(jts) {
  if (jts === null || jts === undefined || Array.isArray(jts)) {
    return jts;
  }

  return Object.entries(jts).map(([label, states]) => ({ label, states }));
}

/*
 * A wast event's `cmd` can be an entire module definition spanning
 * hundreds of lines, so the trace row only shows its first line.
 */
function summarizeCmd(cmd) {
  if (!cmd) return "";

  const firstLine = cmd.split("\n", 1)[0];
  return firstLine.length < cmd.length ? `${firstLine} …` : firstLine;
}

/*
 * A wast block_end's own `cmd` is always "" — the interesting text is
 * the command its matching block_start opened (a module definition, an
 * assertion, ...). Show that instead, as-is: the row/details already
 * mark it as a closing entry via the mirrored chevron icon and the
 * "Block end" step label, so there's no need to also prefix the text.
 *
 * `full` selects between the trace-row rendering (summarized to one
 * line, since a module definition can span hundreds of lines) and the
 * details panel (the complete text, since there's room to show it).
 */
function wastDisplayCmd(index, state, full = false) {
  if (state.kind !== "block_end") {
    return full ? (state.cmd ?? "") : summarizeCmd(state.cmd);
  }

  const startIndex = blockEndStart[index];
  const startCmd = startIndex !== undefined ? trace[startIndex].cmd : null;

  return full ? (startCmd ?? "") : summarizeCmd(startCmd);
}

/*
 * A wast event's `test_res` defaults to "ok" whenever the command isn't
 * actually an assertion (a module definition, `register`, ...) — see
 * `record_wast_cmd` in abstract_trace.ml, which only carries over a real
 * result when one was pending. And even for an assertion, the result
 * isn't known yet at its block_start: it's only settled once the
 * assertion's block_end is reached. So `test_res` is only meaningful
 * for a block_end (or a non-block step) whose command is an assertion;
 * everywhere else this returns `undefined` so the caller hides it.
 */
function assertOutcome(index, state) {
  if (!isWastEvent(state) || state.kind === "block_start") {
    return undefined;
  }

  const cmd =
    state.kind === "block_end"
      ? (trace[blockEndStart[index]] || {}).cmd
      : state.cmd;

  return isAssertCmd(cmd) ? state.test_res : undefined;
}

/* ------------------------------------------------------------------
 * Trace list
 * ------------------------------------------------------------------ */

/*
 * Turn the flat `trace` array into a tree of steps and blocks, where a
 * block is a { start, children, end } group spanning a block_start /
 * block_end pair. Also (re)populates `blockAncestors`, a map from
 * trace index to the list of enclosing block_start indices, which is
 * used to auto-expand a step's parent blocks when it's selected.
 */
function buildTree(traceData) {
  blockAncestors = {};
  blockEndStart = {};
  blockWidens = {};

  let i = 0;

  function parseLevel(ancestors) {
    const nodes = [];

    while (i < traceData.length) {
      const state = traceData[i];

      if (state.kind === "block_start") {
        const startIndex = i;

        blockAncestors[startIndex] = ancestors;
        i++;

        const children = parseLevel([...ancestors, startIndex]);

        let end = null;

        if (i < traceData.length && traceData[i].kind === "block_end") {
          blockAncestors[i] = ancestors;
          blockEndStart[i] = startIndex;
          end = { state: traceData[i], index: i };
          i++;
        }

        nodes.push({
          type: "block",
          start: { state, index: startIndex },
          children,
          end,
        });
      } else if (state.kind === "block_end") {
        // Unmatched block_end: belongs to an enclosing level, so stop
        // here and let the caller consume it.
        return nodes;
      } else {
        blockAncestors[i] = ancestors;
        if (state.kind === "widen" && ancestors.length > 0) {
          (blockWidens[ancestors.at(-1)] ??= []).push(i);
        }
        nodes.push({ type: "step", state, index: i });
        i++;
      }
    }

    return nodes;
  }

  return parseLevel([]);
}

/*
 * Collect the indices of widen events directly inside a node list, not
 * including nested blocks' (those belong to the nested block's own tabs).
 */
function collectDirectWidenIndices(nodes) {
  return nodes
    .filter((node) => node.type === "step" && node.state.kind === "widen")
    .map((node) => node.index);
}

/*
 * Split a loop block's children into fixpoint iterations. A widen event
 * closes the iteration it belongs to, so each iteration is everything
 * since the previous widen, up to and including its own. Anything left
 * after the last widen is an iteration that never got to widen, or, if
 * the fixpoint was already reached, whatever follows it.
 */
function splitIterations(nodes) {
  const iterations = [];
  let current = [];
  let converged = false;

  nodes.forEach((node) => {
    current.push(node);

    if (node.type === "step" && node.state.kind === "widen") {
      converged = node.state.converged === true;
      iterations.push({
        label: `Iteration ${iterations.length + 1}`,
        nodes: current,
        widen: node,
      });
      current = [];
    }
  });

  if (current.length > 0) {
    iterations.push({
      label: converged ? "After fixpoint" : `Iteration ${iterations.length + 1}`,
      nodes: current,
      widen: null,
    });
  }

  return iterations;
}

/*
 * Whether the trace entry at `index` is this node, or is inside it.
 */
function nodeContains(node, index) {
  if (node.type === "step") return node.index === index;

  return (
    node.start.index === index ||
    node.end?.index === index ||
    (blockAncestors[index] || []).includes(node.start.index)
  );
}

/*
 * Render the contents of a block in loop-tab mode: one tab per fixpoint
 * iteration, with only the open iteration's rows below the tab bar.
 */
function renderLoopTabs(blockNode, container) {
  const widenCount = collectDirectWidenIndices(blockNode.children).length;

  if (widenCount === 0) {
    return false;
  }

  const blockIndex = blockNode.start.index;
  const iterations = splitIterations(blockNode.children);

  // The tab holding the selection always wins, so that the selected row
  // is visible; otherwise stay on whichever tab was open last.
  const selectedTab = iterations.findIndex((iteration) =>
    iteration.nodes.some((node) => nodeContains(node, selected)),
  );
  const activeTab =
    selectedTab !== -1 ? selectedTab : (activeLoopTabs.get(blockIndex) ?? 0);
  activeLoopTabs.set(blockIndex, activeTab);

  const wrap = el("div", "loop-tab-group");

  wrap.appendChild(
    el(
      "div",
      "loop-tab-group-header",
      `Loop · ${widenCount} iteration${widenCount === 1 ? "" : "s"}`,
    ),
  );

  const tabbar = el("div", "loop-tab-bar");
  iterations.forEach(({ label, nodes, widen }, position) => {
    const isActive = position === activeTab;
    const tab = el("button", `loop-tab ${isActive ? "active" : ""}`);
    tab.type = "button";
    tab.setAttribute("aria-pressed", String(isActive));

    // Opening an iteration selects its widen event, which is where the
    // details panel shows what was merged and whether it converged.
    const first = nodes[0].type === "step" ? nodes[0].index : nodes[0].start.index;
    const target = widen ? widen.index : first;
    tab.dataset.index = target;

    if (widen) {
      const { converged, instr_id } = widen.state;
      const status =
        converged === true
          ? "converged"
          : converged === false
            ? "iterating"
            : "widen";
      tab.title = `${status} · step #${instr_id}`;
    }

    tab.appendChild(el("span", "loop-tab-label", label));
    tab.addEventListener("click", () => {
      selectState(target);
      // Switching tabs re-renders the list; keep keyboard focus here.
      document
        .querySelector(`.loop-tab[data-index="${target}"]`)
        ?.focus({ preventScroll: true });
    });
    tabbar.appendChild(tab);
  });
  wrap.appendChild(tabbar);

  const rows = el("div", "loop-tab-rows");
  renderNodes(iterations[activeTab].nodes, rows);
  wrap.appendChild(rows);

  container.appendChild(wrap);
  return true;
}

/*
 * Toggle a block between the tree view and the loop-tab view.
 */
function toggleLoopTabs(blockIndex) {
  if (tabModeBlocks.has(blockIndex)) {
    tabModeBlocks.delete(blockIndex);
  } else {
    tabModeBlocks.add(blockIndex);
    // Only make sense if the block is expanded.
    collapsedBlocks.delete(blockIndex);
  }
  renderList();
}

function renderList() {
  const list = $("traceList");
  visibilityObserver.disconnect();
  rowsByIndex = new Map();
  list.innerHTML = "";

  // A single wrapper around the whole tree (rather than rendering rows
  // straight into `#traceList`) so its width can intrinsically size to
  // whatever the deepest/longest row actually needs (see `.trace-tree`
  // in style.css). Every row's own `width: 100%` then cascades down
  // from that, which is what keeps each row's right-aligned badges/id
  // anchored at the same edge regardless of nesting depth, instead of
  // each row separately deciding how wide it needs to be.
  const tree = el("div", "trace-tree");
  renderNodes(traceTree, tree);
  list.appendChild(tree);

  $("stepCount").textContent = `${trace.length} steps`;
  $("stepCount").title = isLongTrace()
    ? `Syntax highlighting is off for traces over ${LONG_TRACE_LENGTH} steps`
    : "";
}

/*
 * Render a list of tree nodes into `container`. Blocks render their
 * start row, then a dedicated <div class="block-children"> holding
 * (recursively) everything inside the block, then their end row. That
 * wrapper div is what gives us indent guides (via CSS). A collapsed
 * block's is left empty: its rows are only created once it's opened.
 */
function renderNodes(nodes, container) {
  // Long lists are split into groups, which the browser can skip as a whole
  // while they're out of view (see `.row-group`).
  if (nodes.length > ROW_GROUP_SIZE) {
    for (let i = 0; i < nodes.length; i += ROW_GROUP_SIZE) {
      const group = el("div", "row-group");
      renderNodes(nodes.slice(i, i + ROW_GROUP_SIZE), group);
      container.appendChild(group);
    }
    return;
  }

  nodes.forEach((node) => {
    if (node.type === "step") {
      container.appendChild(renderRow(node.state, node.index));
      return;
    }

    container.appendChild(renderRow(node.start.state, node.start.index, node));

    const collapsed = collapsedBlocks.has(node.start.index);
    const childrenWrap = el(
      "div",
      `block-children ${collapsed ? "is-collapsed" : ""}`,
    );
    const childrenInner = el("div", "block-children-inner");
    childrenWrap.dataset.blockIndex = node.start.index;

    if (collapsed) {
      // Not rendered until it's opened, which renders the list again.
    } else if (
      tabModeBlocks.has(node.start.index) &&
      renderLoopTabs(node, childrenInner)
    ) {
      // loop-tab mode: only the open iteration was rendered
    } else {
      renderNodes(node.children, childrenInner);
    }
    childrenWrap.appendChild(childrenInner);
    container.appendChild(childrenWrap);

    if (node.end) {
      container.appendChild(renderRow(node.end.state, node.end.index));
    }
  });
}

function renderRow(state, index, blockNode) {
  const button = el(
    "button",
    `trace-row kind-${state.kind} ${index === selected ? "active" : ""}`,
  );
  button.dataset.index = index;
  rowsByIndex.set(index, button);

  const content = el("span", "row-content");
  content.appendChild(getKindIcon(state.kind, blockNode));

  // Badges + the step id are grouped into one sticky trailing element
  // (see .row-end in style.css) so they stay reachable and aligned at
  // the right edge of the visible list regardless of how far a deeply
  // nested/long row extends off-screen.
  const rowEnd = el("span", "row-end");

  if (isWastEvent(state)) {
    const outcome = assertOutcome(index, state);
    if (outcome === "ok") {
      content.appendChild(getTestPassBadge());
    }

    content.appendChild(
      highlightWasmWhenVisible(el("code", "instr"), wastDisplayCmd(index, state)),
    );

    if (outcome !== undefined && outcome !== "ok") {
      rowEnd.appendChild(getTestResultBadge(outcome));
    }

  } else {
    content.appendChild(highlightWasmWhenVisible(el("code", "instr"), state.instr));

    if (state.kind === "join" || state.kind === "widen") {
      rowEnd.appendChild(getKindBadge(state));
    }

    if (state.warnings && state.warnings.length > 0) {
      const badge = el("span", "badge badge-warning row-badge", "warning");
      badge.title = state.warnings.join("\n");
      rowEnd.appendChild(badge);
    }

  }

  // The step number, as in the details panel. Not `instr_id`, which names
  // the instruction in the program and so repeats on every loop iteration.
  const stepId = el("span", "row-step-id", `#${state.id}`);
  stepId.title = `Step ${state.id}`;
  if (!isWastEvent(state)) stepId.title += ` · instr_id ${state.instr_id}`;
  rowEnd.appendChild(stepId);

  content.appendChild(rowEnd);
  button.appendChild(content);
  button.addEventListener("click", () => selectState(index));

  // Double-clicking a block's start or end row toggles it open/closed,
  // mirroring a click on its start row's chevron.
  if (state.kind === "block_start") {
    button.addEventListener("dblclick", () => toggleBlock(index));

    const widenIndices = collectDirectWidenIndices(blockNode.children);
    if (widenIndices.length > 0) {
      /*
       * A <span role="button"> rather than a real <button> (the row
       * itself is already a <button> — same convention as the block
       * start's chevron icon).
       */
      const loopButton = el("span", "loop-toggle");
      loopButton.textContent = "Loop tabs";
      loopButton.title = "Show loop fixpoint iterations as tabs";
      loopButton.setAttribute("role", "button");
      loopButton.setAttribute("tabindex", "0");
      loopButton.setAttribute("aria-pressed", String(tabModeBlocks.has(index)));
      loopButton.classList.toggle("is-active", tabModeBlocks.has(index));
      const toggle = (event) => {
        event.stopPropagation();
        event.preventDefault();
        toggleLoopTabs(index);
      };
      loopButton.addEventListener("click", toggle);
      loopButton.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          toggle(event);
        }
      });
      // Leading the trailing group, so the step id stays right-aligned
      // with every other row's.
      rowEnd.prepend(loopButton);
    }
  } else if (state.kind === "block_end") {
    button.addEventListener("dblclick", () => {
      const startIndex = blockEndStart[index];
      if (startIndex !== undefined) toggleBlock(startIndex);
    });
  }

  return button;
}

/*
 * A short badge for a wast event whose `test_res` isn't "ok" — either
 * a plain failure string or a `{expected, got}` mismatch.
 */
function getTestResultBadge(testRes) {
  const badge = el("span", "badge badge-fail row-badge", "fail");
  badge.title =
    testRes && typeof testRes === "object"
      ? `expected: ${testRes.expected}\ngot: ${testRes.got}`
      : String(testRes);
  return badge;
}

/*
 * A check-mark badge for a wast event whose assertion passed
 * (`assertOutcome` returned "ok").
 */
function getTestPassBadge() {
  const badge = el("span", "badge badge-pass row-badge", "✓");
  badge.title = "passed";
  return badge;
}

/*
 * A short badge next to the instruction text for "join" (branches
 * merging back together) and "widen" (a loop fixpoint iteration) rows
 * — the two abstract-interpreter-specific events that would otherwise
 * be indistinguishable from a plain step at a glance.
 */
function getKindBadge(state) {
  let text = "join";
  if (state.kind === "widen") {
    text =
      state.converged === true
        ? "widen · converged"
        : state.converged === false
          ? "widen · iterating"
          : "widen";
  }

  return el("span", `badge row-badge badge-${state.kind}`, text);
}

function getKindIcon(kind, blockNode) {
  if (kind === "block_start") {
    // A <span role="button"> rather than a real <button>: the row
    // itself is already a <button>, and nesting interactive controls
    // is invalid HTML that browsers render/focus inconsistently.
    const collapsed = collapsedBlocks.has(blockNode.start.index);
    const icon = el("span", "kind-icon block-start-icon");

    icon.classList.toggle("is-expanded", !collapsed);
    icon.title = collapsed ? "Expand block" : "Collapse block";
    icon.setAttribute("role", "button");
    icon.setAttribute("tabindex", "0");
    icon.setAttribute("aria-expanded", String(!collapsed));

    /*
     * A single CSS-drawn triangle that rotates on expand/collapse,
     * rather than swapping between two different glyphs (▶/▼), which
     * render at inconsistent sizes/baselines across fonts/platforms.
     */
    icon.appendChild(el("span", "chevron"));

    const toggle = (event) => {
      // Don't also trigger the row's own click (which selects it).
      event.stopPropagation();
      event.preventDefault();
      toggleBlock(blockNode.start.index);
    };

    icon.addEventListener("click", toggle);
    icon.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        toggle(event);
      }
    });

    return icon;
  }

  if (kind === "block_end") {
    // Same CSS-drawn triangle as the block-start icon (mirrored,
    // static), rather than the "◀" glyph, so the pair reads as a
    // matched pair instead of two differently-rendered characters.
    const icon = el("span", "kind-icon block-end-icon");
    icon.appendChild(el("span", "chevron"));
    return icon;
  }

  if (kind === "join" || kind === "widen") {
    const icon = el("span", "kind-icon");
    icon.appendChild(el("span", `kind-dot ${kind}-dot`));
    return icon;
  }

  return el("span");
}

/*
 * Show/hide the contents of a block by toggling its collapsed state
 * and re-rendering the list.
 */
function toggleBlock(startIndex) {
  if (collapsedBlocks.has(startIndex)) {
    collapsedBlocks.delete(startIndex);
  } else {
    collapsedBlocks.add(startIndex);
  }

  renderList();
}

/* ------------------------------------------------------------------
 * Term definitions
 * ------------------------------------------------------------------ */

const INFIX_OPERATORS = {
  add: "+",
  sub: "-",
  mul: "*",
  div: "/",
  rem: "%",
  and: "&",
  or: "|",
  xor: "^",
  shl: "<<",
  shr: ">>",
  eq: "==",
  ne: "!=",
  lt: "<",
  le: "<=",
  gt: ">",
  ge: ">=",
};

const SIGNEDNESS = { s: " (signed)", u: " (unsigned)" };

/*
 * The state a trace event leaves behind, or `null` if there isn't one.
 */
function stateAfter(index) {
  const event = trace[index];
  if (!event || isWastEvent(event)) return null;

  const state = event.kind === "widen" ? widenResult(index) : event;
  return Array.isArray(state?.stack) ? state : null;
}

/*
 * Every value in a state, labelled with where it lives.
 */
function stateSlots(state) {
  return [
    ["local", state?.locals],
    ["global", state?.globals],
    ["stack", state?.stack],
  ].flatMap(([section, values]) =>
    (normalizeValues(values) ?? []).map((value, position) => ({
      label: `${section} ${value.key ?? position}`,
      value,
    })),
  );
}

/*
 * A value as an operand: its term, or for a constant the bare constant
 * ("i32 {2}" -> "2").
 */
function operandPart(value) {
  if (value.term !== null) return { term: value.term };
  return value.text.replace(/^\w+\s+/, "").replace(/^\{([^;{}]*)\}$/, "$1");
}

/*
 * What an instruction computed, as `{ term, parts }`: it popped its operands
 * off `before` and pushed the result. `null` for instructions that don't
 * compute a new value from the stack.
 */
function instructionDefinition(instr, before, after) {
  const match = instr.match(/^(?:(?:i32|i64|f32|f64|v128|\w+x\d+)\.(\S+)|(select)\b)/);
  if (!match || !before || !after) return null;

  const operation = match[1] ?? match[2];
  if (/const|store/.test(operation)) return null;

  const stackBefore = normalizeValues(before.stack);
  const stackAfter = normalizeValues(after.stack);
  const result = stackAfter.at(-1);
  const arity = stackBefore.length - stackAfter.length + 1;
  if (!result || result.term === null || arity < 1) return null;

  const operands = stackBefore.slice(-arity).map(operandPart);
  const [, name, sign] = operation.match(/^([a-z]+?)(?:_([su]))?$/) ?? [];
  const infix = INFIX_OPERATORS[name];

  const parts =
    infix && arity === 2
      ? [operands[0], ` ${infix} `, operands[1], SIGNEDNESS[sign] ?? ""]
      : [
          `${match[0]}(`,
          ...operands.flatMap((operand, i) => (i > 0 ? [", ", operand] : [operand])),
          ")",
        ];

  return { term: result.term, parts };
}

/*
 * The values an instruction took off the stack to use them. `drop` only
 * discards its operand, so it doesn't count.
 */
function consumedValues(instr, before, after) {
  if (!before) return [];
  const stack = normalizeValues(before.stack);

  // These always take one value, and may leave no state behind to compare
  // with (a branch that's always taken).
  if (/^(?:local\.(?:set|tee)|global\.set|br_if|br_table|if)\b/.test(instr)) {
    return stack.slice(-1);
  }

  const match = instr.match(/^(?:(?:i32|i64|f32|f64|v128|\w+x\d+)\.(\S+)|select\b)/);
  if (!match || !after || /const/.test(match[1] ?? "")) return [];

  const results = /store/.test(match[1] ?? "") ? 0 : 1;
  const count = stack.length - after.stack.length + results;
  return count > 0 ? stack.slice(-count) : [];
}

/*
 * Works out how each term was computed. The trace only names terms, but a
 * term never changes once created, so the step where it first appears says
 * where it comes from: an instruction's operands, a loop's widening, or
 * branches joining. Terms that only ever show up in the context (such as the
 * boolean behind a comparison) are never in a state, so they get none.
 */
function collectDefinitions() {
  termDefinitions = new Map();
  termUses = new Map();
  termProducers = new Map();
  termConsumers = new Map();

  const record = (map, term, index) => {
    if (term === null) return;
    if (!map.has(term)) map.set(term, []);
    if (map.get(term).at(-1) !== index) map.get(term).push(index);
  };

  const define = (term, parts) => {
    if (term === null || termDefinitions.has(term)) return;

    const operands = parts.flatMap((part) => (part.term ? [part.term] : []));
    // Codex can simplify a result to one of its operands ("x + 0").
    if (operands.includes(term)) return;

    termDefinitions.set(term, { parts, operands });
    operands.forEach((operand) => {
      if (!termUses.has(operand)) termUses.set(operand, new Set());
      termUses.get(operand).add(term);
    });
  };

  let before = null;

  trace.forEach((event, index) => {
    const after = stateAfter(index);

    if (event.kind === "step" && !isWastEvent(event)) {
      const definition = instructionDefinition(event.instr, before, after);
      if (definition) {
        define(definition.term, definition.parts);
        const isOperand = definition.parts.some((part) => part.term === definition.term);
        if (!isOperand) record(termProducers, definition.term, index);
      }
    }

    if (!isWastEvent(event) && (event.kind === "step" || event.kind === "block_start")) {
      consumedValues(event.instr, before, after).forEach((value) => {
        record(termConsumers, value.term, index);
      });
    }

    if (event.kind === "widen") {
      const iteration = loopWidensFor(index).indexOf(index) + 1;
      stateSlots(widenInput(event, "next")).forEach(({ label, value }) => {
        define(value.term, [
          `${label} after iteration ${iteration}, joined with its initial value`,
        ]);
        if (!termProducers.has(value.term)) record(termProducers, value.term, index);
      });
      stateSlots(after).forEach(({ label, value }) => {
        define(value.term, [`${label} at the start of an iteration, after widening`]);

        // Each widening starts another iteration with the same loop variable,
        // except the last, which found there was nothing left to change.
        const isLoopVariable =
          termProducers.get(value.term)?.every((i) => trace[i].kind === "widen") ?? true;
        if (isLoopVariable && event.converged !== true) {
          record(termProducers, value.term, index);
        }
      });
    }

    if (event.kind === "join") {
      const [left, right] = (event.inputs ?? []).map((input) =>
        new Map(stateSlots(input.state).map(({ label, value }) => [label, value])),
      );
      stateSlots(after).forEach(({ label, value }) => {
        const a = left?.get(label);
        const b = right?.get(label);
        if (a && b && value.term !== a.term && value.term !== b.term) {
          record(termProducers, value.term, index);
          define(value.term, [operandPart(a), " or ", operandPart(b), ", depending on the branch"]);
        }
      });
    }

    stateSlots(after).forEach(({ label, value }) => {
      define(value.term, [
        event.kind === "block_end"
          ? `${label}, joined at the end of ${event.instr}`
          : `introduced at step ${event.id}, ${event.instr}`,
      ]);
      if (!termProducers.has(value.term)) record(termProducers, value.term, index);
    });

    before = after;
  });
}

/*
 * The step that computed `term` as seen from `index`: a loop computes the
 * same term once per iteration, so it's the last time before that point.
 */
function producerOf(term, index) {
  const producers = termProducers.get(term) ?? [];
  return producers.findLast((producer) => producer <= index) ?? producers[0];
}

/*
 * The instructions using the value of `term` seen from `index`, up to the
 * next time that term is computed.
 */
function consumersOf(term, index) {
  const producer = producerOf(term, index);
  if (producer === undefined) return [];

  const next =
    termProducers.get(term).find((other) => other > producer) ?? Infinity;
  return (termConsumers.get(term) ?? []).filter(
    (consumer) => consumer > producer && consumer < next,
  );
}

/*
 * A term's name, as a button leading to the step that computed it. Plain
 * text if that step isn't known, or is the one already selected.
 */
function renderTermName(term) {
  const definition = definitionText(term);
  const producer = producerOf(term, selected);
  const isLink = producer !== undefined && producer !== selected;

  const name = el(isLink ? "button" : "span", "term-name", term);
  const title = definition ? [`${term} = ${definition}`] : [];

  if (isLink) {
    name.type = "button";
    title.push(`Click to go to step ${trace[producer].id}, which computed it`);
    name.addEventListener("click", () => {
      selectState(producer);
      findRow(producer)?.scrollIntoView({ block: "nearest" });
    });
  } else if (producer === selected) {
    title.push("Computed by this step");
  }

  name.title = title.join("\n");
  return name;
}

function definitionText(term) {
  const definition = termDefinitions.get(term);
  if (!definition) return null;
  return definition.parts.map((part) => part.term ?? part).join("");
}

/*
 * Every term reachable from `term` through `next`, not counting itself.
 */
function followTerms(term, next) {
  const reached = new Set();
  const pending = [term];

  while (pending.length > 0) {
    for (const neighbor of next(pending.pop())) {
      if (neighbor === term || reached.has(neighbor)) continue;
      reached.add(neighbor);
      pending.push(neighbor);
    }
  }

  return reached;
}

/*
 * The terms `term` was computed from, directly or through other terms.
 */
function termDependencies(term) {
  return followTerms(term, (name) => termDefinitions.get(name)?.operands ?? []);
}

/*
 * The terms computed from `term`, directly or through other terms.
 */
function termUsers(term) {
  return followTerms(term, (name) => termUses.get(name) ?? []);
}

/* ------------------------------------------------------------------
 * State details
 * ------------------------------------------------------------------ */

function widenInput(state, name) {
  return state.inputs?.find((input) => input.name === name)?.state ?? null;
}

/*
 * The state a widen event produced. The next iteration starts from it, so
 * the loop's next widen lists it as its "previous" input. A converged widen
 * changes nothing, so there it's this widen's own "previous". `null` when
 * the trace has no later widen to read it from.
 */
function widenResult(index) {
  if (trace[index].converged === true) {
    return widenInput(trace[index], "previous");
  }

  const widens = loopWidensFor(index);
  const nextWiden = widens[widens.indexOf(index) + 1];
  return nextWiden === undefined ? null : widenInput(trace[nextWiden], "previous");
}

/*
 * The line above the state cards: what the state is when that isn't
 * obvious (a widen's), or why there isn't one. Empty for a plain step.
 */
function stateNote(index, hasState) {
  const state = trace[index];

  if (state.kind === "widen") {
    if (!hasState) return "The trace doesn't record the state after this widen.";
    if (state.converged === true) {
      return "Fixpoint reached: this iteration added nothing new, so the loop stops here.";
    }
    const iteration = loopWidensFor(index).indexOf(index) + 1;
    return `State after widening, which iteration ${iteration + 1} starts from.`;
  }

  if (hasState) return "";
  if (isWastEvent(state)) return "Script commands have no machine state.";
  if (Object.keys(state.jts ?? {}).length > 0) {
    return "With these values, this step always jumps, so execution never falls through to the next one.";
  }
  return "Execution doesn't continue past this step, so there is no state after it.";
}

function findRow(index) {
  return rowsByIndex.get(index);
}

function selectState(index) {
  const previouslySelected = selected;
  selected = index;

  const state = trace[index];
  const previousState = index > 0 ? trace[index - 1] : null;
  const previousState2 = index > 1 ? trace[index - 2] : null;

  const ancestors = blockAncestors[index] || [];
  const wasHidden = ancestors.some((a) => collapsedBlocks.has(a));

  ancestors.forEach((a) => collapsedBlocks.delete(a));

  // A row in a collapsed block, or in a loop iteration whose tab isn't open,
  // doesn't exist in the DOM; re-rendering opens the right tab. Otherwise leave the rows alone,
  // since replacing them mid-double-click would swallow the dblclick.
  if (wasHidden || !findRow(index)) {
    renderList();
  }

  findRow(previouslySelected)?.classList.remove("active");
  findRow(index)?.classList.add("active");

  $("emptyState").classList.add("is-hidden");
  $("details").classList.remove("is-hidden");

  const isWast = isWastEvent(state);

  $("stepLabel").textContent = getStepLabel(state);
  const instructionText = isWast
    ? wastDisplayCmd(index, state, true)
    : state.instr;
  highlightWasm($("instruction"), instructionText);
  sizeInstructionText($("instruction"), instructionText);
  $("instrId").textContent = isWast ? `id ${state.id}` : `instr_id ${state.instr_id}`;

  // A widen event doesn't record its own result, but it can be found
  // elsewhere in the trace (see `widenResult`).
  const isWiden = state.kind === "widen";
  const shownState = isWiden ? widenResult(index) : state;

  // `null` means the instruction has no successor state at all (it
  // traps, returns, or this path is unreachable): show a single
  // banner instead of four cards each individually saying so.
  const hasState = shownState?.stack !== null && shownState?.stack !== undefined;
  const note = stateNote(index, hasState);
  $("noStateBanner").textContent = note;
  $("noStateBanner").classList.toggle("is-hidden", note === "");
  $("noStateBanner").classList.toggle("has-state", hasState);
  $("stateSections").classList.toggle("is-hidden", !hasState);

  let diffAgainst = null;

  if (hasState) {
    /*
     * A `br` jumps straight to its target: the "previous" state to diff
     * against is whatever came before the branch, two steps back, not
     * the branch instruction's own (now-discarded) state. `previousState`
     * can also be a wast event (a block/assertion boundary), which has no
     * `.instr` at all, so that check is skipped rather than crashing.
     * A widen's result is compared with the state its iteration began
     * from, so what stands out is what widening changed.
     */
    diffAgainst = isWiden
      ? widenInput(state, "previous")
      : state.instr.startsWith("br ")
      ? null
      : previousState &&
          !isWastEvent(previousState) &&
          previousState.instr.startsWith("br")
        ? previousState2
        : previousState;

    renderValues("stack", shownState.stack, diffAgainst?.stack);
    renderValues("locals", shownState.locals, diffAgainst?.locals);
    renderValues("callStack", shownState.call_stack, diffAgainst?.call_stack);
    renderValues("globals", shownState.globals, diffAgainst?.globals);

    $("stackCount").textContent = countLabel(shownState.stack);
    $("localsCount").textContent = countLabel(shownState.locals);
    $("callStackCount").textContent = countLabel(shownState.call_stack);
    $("globalsCount").textContent = countLabel(shownState.globals);
  }

  renderWarnings(state.warnings);
  renderContext(state.context, diffAgainst?.context);
  renderEvolution(index);
  renderMergeInputs(state, index);
  renderJumpTargets(state.jts);
  renderTestResult(assertOutcome(index, state));

  // What was highlighted belonged to the step shown before.
  highlightTerm(undefined);
}

/*
 * `testRes` is the result of `assertOutcome`: "ok", a `{expected, got}`
 * mismatch, a plain failure message, or `undefined` for anything that isn't a concluded assertion
 * (hidden entirely in that case).
 */
function renderTestResult(testRes) {
  const card = $("testResultCard");
  const container = $("testResult");

  container.innerHTML = "";

  if (testRes === undefined) {
    card.classList.add("is-hidden");
    return;
  }

  card.classList.remove("is-hidden");

  if (testRes === "ok") {
    container.appendChild(el("div", "value test-result-pass", "✓ Passed"));
    return;
  }

  if (testRes === null || typeof testRes !== "object") {
    container.appendChild(
      el("div", "value test-result-fail", `Failed: ${testRes}`),
    );
    return;
  }

  container.appendChild(
    el("div", "value test-result-fail", `Expected: ${testRes.expected}`),
  );
  container.appendChild(
    el("div", "value test-result-fail", `Got: ${testRes.got}`),
  );
}

/*
 * `context` is the abstract domain's pretty-printed internal context for
 * this step (e.g. constraint/allocation bookkeeping), mainly useful for
 * debugging the interpreter itself. `null`/`undefined` when the step has
 * no successor state (see `hasState` above), in which case there's no
 * context to show.
 *
 * Entries this step added or changed are highlighted, like the values in
 * the state cards. Without a `previousContext` (right after a widen, say)
 * there's no telling, so nothing is.
 */
function renderContext(context, previousContext = null) {
  const card = $("contextCard");

  if (!context) {
    card.classList.add("is-hidden");
    return;
  }

  card.classList.remove("is-hidden");

  const container = $("context");
  const parsed = parseContext(context);

  // An unexpected printer format is still worth showing verbatim.
  if (parsed === null) {
    container.textContent = context;
    return;
  }

  container.innerHTML = "";
  const header = el("span", "context-id", "Context id ");
  header.appendChild(el("strong", "", parsed.id));
  if (termDefinitions.size > 0) {
    const legend = el("span", "context-legend");
    legend.appendChild(el("span", "legend-dependency", "depends on"));
    legend.appendChild(el("span", "legend-user", "used by"));
    legend.title = "Point at a value to see what it depends on and what uses it";
    header.appendChild(legend);
  }
  container.appendChild(header);

  if (parsed.entries.length === 0) {
    container.appendChild(el("span", "context-empty", "empty"));
  }

  const previousEntries = previousContext
    ? parseContext(previousContext)?.entries
    : undefined;
  const previousValues =
    previousEntries &&
    new Map(previousEntries.map((entry) => [entry.term, entry.value]));

  parsed.entries.forEach(({ term, value }) => {
    const row = el("span", "context-entry");
    row.dataset.term = term;
    if (previousValues && previousValues.get(term) !== value) {
      row.classList.add(previousValues.has(term) ? "changed" : "added");
    }
    row.appendChild(renderTermName(term));
    row.appendChild(el("span", "context-entry-value", value));

    const definition = termDefinitions.get(term);
    if (definition) {
      const formula = el("span", "context-entry-definition", "= ");
      definition.parts.forEach((part) => {
        if (part.term) {
          const operand = renderTermName(part.term);
          operand.dataset.term = part.term;
          formula.appendChild(operand);
        } else {
          formula.append(part);
        }
      });
      row.appendChild(formula);
    }
    container.appendChild(row);
  });
}

/*
 * Parses a printed context, "Context{id=4, <(B:18)> -> {0; 2} ...}", into
 * its id and its `{ term, value }` entries. Entries are separated by ";" or
 * a newline depending on their type, so they're split on where the next one
 * starts instead. `null` if the text isn't in this form.
 */
function parseContext(text) {
  const match = text.trim().match(/^Context\{id=(\d+),\s*(.*)\}$/s);
  if (!match) return null;

  const [, id, rawBody] = match;
  const body = rawBody.trim();
  if (body === "<empty>") return { id, entries: [] };

  const starts = [...body.matchAll(/<\((\w:\d+)\)> -> /g)];
  if (starts.length === 0 || starts[0].index !== 0) return null;

  const entries = starts.map((start, i) => ({
    term: start[1],
    value: body
      .slice(start.index + start[0].length, starts[i + 1]?.index)
      .trim()
      .replace(/;$/, ""),
  }));

  return { id, entries };
}

/*
 * Pointing at a value, or at a context entry, highlights everything in the
 * details panel that shares its term, and in two other colors the terms it
 * depends on and the terms that use it. Term names stay unique for the
 * whole trace, so matching on the name alone is safe.
 */
function highlightTerm(term) {
  const dependencies = termDependencies(term);
  const users = termUsers(term);

  document.querySelectorAll(".details-panel [data-term]").forEach((node) => {
    node.classList.toggle("is-linked", node.dataset.term === term);
    node.classList.toggle("is-dependency", dependencies.has(node.dataset.term));
    node.classList.toggle("is-user", users.has(node.dataset.term));
  });

  markInstructions(term);
}

/*
 * Marks the trace rows behind a highlighted term: the step that computed it,
 * the steps that computed its operands, and the instructions that use it.
 * Only direct links, so that a long chain doesn't light up the whole list.
 * Rows that aren't shown (a collapsed block, another tab) are left alone.
 */
function markInstructions(term) {
  const marks = ["marks-origin", "marks-dependency", "marks-user"];
  document
    .querySelectorAll(marks.map((mark) => `.trace-row.${mark}`).join(", "))
    .forEach((row) => row.classList.remove(...marks));

  const producer = producerOf(term, selected);
  if (producer === undefined) return;

  findRow(producer)?.classList.add("marks-origin");
  (termDefinitions.get(term)?.operands ?? []).forEach((operand) => {
    findRow(producerOf(operand, producer))?.classList.add("marks-dependency");
  });
  consumersOf(term, selected).forEach((consumer) => {
    findRow(consumer)?.classList.add("marks-user");
  });
}

$("details").addEventListener("mouseover", (event) => {
  highlightTerm(event.target.closest("[data-term]")?.dataset.term);
});
$("details").addEventListener("mouseleave", () => highlightTerm(undefined));

// The same for the keyboard, moving through the term names.
$("details").addEventListener("focusin", (event) => {
  highlightTerm(event.target.closest("[data-term]")?.dataset.term);
});
$("details").addEventListener("focusout", () => highlightTerm(undefined));

/*
 * Warnings raised by the interpreter's post-hoc invariant checks (e.g.
 * "possible division by zero"), attached to whichever trace event(s)
 * correspond to the flagged instruction. Shown regardless of whether
 * the step has a successor state, since a trap can still be flagged.
 */
function renderWarnings(warnings) {
  const card = $("warningsCard");
  const container = $("warnings");

  container.innerHTML = "";

  if (!warnings || warnings.length === 0) {
    card.classList.add("is-hidden");
    return;
  }

  card.classList.remove("is-hidden");
  $("warningsCount").textContent = warnings.length;

  warnings.forEach((message) => {
    container.appendChild(el("div", "value warning-value", message));
  });
}

/*
 * The widen events of the loop that `index` belongs to, when it's the
 * loop's own start or end row, or one of its widen events. Empty for
 * everything else.
 */
function loopWidensFor(index) {
  let start = index;
  if (trace[index].kind === "block_end") start = blockEndStart[index];
  if (trace[index].kind === "widen") start = blockAncestors[index]?.at(-1);
  return blockWidens[start] ?? [];
}

/*
 * One row per local / global / stack slot, holding its printed value at
 * the start of each iteration (`null` where it doesn't exist).
 *
 * A widen event records no resulting state, but its "previous" input is
 * the state that iteration started from: the interpreter widens it with
 * the state at the loop's back edge, then runs the next iteration from the
 * result. So on a converged widen, "previous" is the fixpoint itself.
 */
function collectEvolution(widens) {
  const rows = new Map();

  widens.forEach((widenIndex, column) => {
    const start = trace[widenIndex].inputs?.find(
      (input) => input.name === "previous",
    )?.state;

    [
      ["local", start?.locals],
      ["global", start?.globals],
      ["stack", start?.stack],
    ].forEach(([section, values]) => {
      (normalizeValues(values) ?? []).forEach((value, position) => {
        const label = `${section} ${value.key ?? position}`;
        if (!rows.has(label)) {
          rows.set(label, { label, section, values: widens.map(() => null) });
        }
        rows.get(label).values[column] = value.text;
      });
    });
  });

  // A value first seen in a later iteration would otherwise come after
  // the other sections' rows.
  const order = ["local", "global", "stack"];
  return [...rows.values()].sort(
    (a, b) => order.indexOf(a.section) - order.indexOf(b.section),
  );
}

/*
 * Shows how a loop's values change from one iteration to the next.
 */
function renderEvolution(index) {
  const card = $("evolutionCard");
  const container = $("evolution");
  const widens = loopWidensFor(index);

  container.innerHTML = "";
  card.classList.toggle("is-hidden", widens.length === 0);
  if (widens.length === 0) return;

  const isChanging = (row) =>
    row.values.some((value) => value !== row.values[0]);

  const rows = collectEvolution(widens);
  const changing = rows.filter(isChanging);
  const unchangedCount = rows.length - changing.length;
  const visible = showUnchangedValues ? rows : changing;

  if (changing.length === 0) {
    container.appendChild(
      el("p", "evolution-note", "No value changes between iterations."),
    );
  }

  if (visible.length > 0) {
    const scroller = el("div", "evolution-scroll");
    const table = el("table", "evolution-table");

    const headRow = el("tr");
    const corner = el("th", "", "Value");
    corner.scope = "col";
    headRow.appendChild(corner);

    let activeHeader = null;
    widens.forEach((widenIndex, column) => {
      const header = el("th", widenIndex === index ? "active" : "");
      header.scope = "col";

      const button = el("button", "", `Iteration ${column + 1}`);
      button.type = "button";
      button.title = "Go to the end of this iteration";
      button.addEventListener("click", () => {
        selectState(widenIndex);
        // Selecting redraws this table; keep keyboard focus here.
        $("evolution")
          .querySelectorAll("th button")
          [column]?.focus({ preventScroll: true });
      });
      header.appendChild(button);

      if (trace[widenIndex].converged === true) {
        header.appendChild(el("span", "badge badge-converged", "fixpoint"));
      }
      if (widenIndex === index) activeHeader = header;
      headRow.appendChild(header);
    });
    const head = el("thead");
    head.appendChild(headRow);
    table.appendChild(head);

    const body = el("tbody");
    visible.forEach(({ label, values }) => {
      const row = el("tr");
      const name = el("th", "", label);
      name.scope = "row";
      row.appendChild(name);

      values.forEach((value, column) => {
        // Most cells here are changes, so they're only marked lightly,
        // except in the selected iteration's column (see style.css).
        const cell = el("td", "", value ?? "—");
        if (column > 0) {
          const isSame = value === values[column - 1];
          cell.classList.add(isSame ? "is-same" : "is-changed");
        }
        cell.classList.toggle("is-current", widens[column] === index);
        row.appendChild(cell);
      });
      body.appendChild(row);
    });
    table.appendChild(body);
    scroller.appendChild(table);
    container.appendChild(scroller);

    // With many iterations, bring the selected one into view.
    if (activeHeader) {
      scroller.scrollLeft =
        activeHeader.offsetLeft -
        (scroller.clientWidth - activeHeader.offsetWidth) / 2;
    }
  }

  if (unchangedCount > 0) {
    const toggle = el(
      "button",
      "evolution-toggle",
      showUnchangedValues
        ? "Hide unchanged values"
        : `Show ${unchangedCount} unchanged value${unchangedCount === 1 ? "" : "s"}`,
    );
    toggle.type = "button";
    toggle.addEventListener("click", () => {
      showUnchangedValues = !showUnchangedValues;
      renderEvolution(index);
      $("evolution").querySelector(".evolution-toggle").focus();
    });
    container.appendChild(toggle);
  }
}

/*
 * The label (and tooltip) for one merge input. The trace calls a widen's
 * inputs "previous" and "next", which reads as if "next" were the next
 * iteration's state; name them after the iteration they come from instead.
 */
function describeMergeInput(state, index, name) {
  if (state.kind !== "widen") return { label: name };

  const position = loopWidensFor(index).indexOf(index);
  const iteration = position === -1 ? "iteration" : `iteration ${position + 1}`;

  switch (name) {
    case "previous":
      return {
        label: `Start of ${iteration}`,
        title: "The state this iteration began with",
      };

    case "next":
      return {
        label: `After ${iteration}`,
        title:
          "The state when the loop jumps back, joined with the state the loop was first entered with",
      };

    default:
      return { label: name };
  }
}

/*
 * `inputs` is populated for "join" (branches merging back together,
 * e.g. after an if/else) and "widen" (one loop fixpoint iteration)
 * steps: the named states that were combined to produce this step's
 * resulting state. Hidden entirely for every other kind. For "widen"
 * steps, `converged` additionally says whether this iteration reached
 * the fixpoint (the loop is about to exit) or will run another lap.
 */
function renderMergeInputs(state, index) {
  const card = $("mergeInputsCard");
  const container = $("mergeInputs");
  const convergedBadge = $("mergeInputsConverged");

  container.innerHTML = "";
  convergedBadge.textContent = "";
  convergedBadge.className = "badge";

  if (!state.inputs || state.inputs.length === 0) {
    card.classList.add("is-hidden");
    return;
  }

  card.classList.remove("is-hidden");
  $("mergeInputsTitle").textContent =
    state.kind === "widen" ? "Before widening" : "Join inputs";

  if (state.kind === "widen" && typeof state.converged === "boolean") {
    convergedBadge.textContent = state.converged ? "converged" : "iterating";
    convergedBadge.classList.add(
      state.converged ? "badge-converged" : "badge-iterating",
    );
  }

  // A widen's inputs are the same state one lap apart, so mark what the
  // lap changed. A join's are alternatives: neither comes before the other.
  const previous =
    state.kind === "widen"
      ? state.inputs.find((input) => input.name === "previous")
      : undefined;

  const expanded = true;
  state.inputs.forEach((input) => {
    container.appendChild(
      renderJumpTargetItem(
        { ...describeMergeInput(state, index, input.name), states: [input.state] },
        expanded,
        input === previous ? null : previous?.state,
      ),
    );
  });
}

/*
 * `jts` is the set of abstract states the interpreter would reach by
 * jumping to each candidate branch target from this step. It's
 * `null`/`undefined` when the instruction can't branch (e.g. a
 * `block_start`), in which case the card is hidden entirely rather
 * than shown empty. Each target is collapsed by default; expanding it
 * reveals the same Stack / Locals / Call stack / Globals breakdown
 * shown for the current state, rather than a raw dumped string.
 */
function renderJumpTargets(jts) {
  const card = $("jumpTargetsCard");
  const container = $("jumpTargets");

  container.innerHTML = "";

  const targets = normalizeJts(jts);

  if (targets === null || targets === undefined || targets.length === 0) {
    card.classList.add("is-hidden");
    return;
  }

  card.classList.remove("is-hidden");
  $("jumpTargetsCount").textContent = targets.length;

  targets.forEach((jumpTarget) => {
    container.appendChild(renderJumpTargetItem(jumpTarget, true));
  });
}

function countLabel(values) {
  const normalized = normalizeValues(values);
  return normalized === null || normalized === undefined
    ? "—"
    : normalized.length;
}

function emptyValue(text, noState = false) {
  const node = el("div", "value empty-value", text);
  if (noState) node.classList.add("no-state");
  return node;
}

/*
 * `previousState`, when given, is the state to highlight changes against.
 */
function renderJumpTargetItem(
  jumpTarget,
  expanded = false,
  previousState = null,
) {
  const states = jumpTarget.states || [];

  const header = el(
    "button",
    `jump-target-header ${expanded ? "is-expanded" : ""}`,
  );
  header.type = "button";
  if (jumpTarget.title) header.title = jumpTarget.title;
  header.setAttribute("aria-expanded", String(expanded));
  header.appendChild(el("span", "chevron"));
  header.appendChild(el("span", "jump-target-label", jumpTarget.label));
  header.appendChild(
    el(
      "span",
      "jump-target-meta muted",
      states.length === 1
        ? states[0] == null
          ? "unreachable"
          : ""
        : `${states.length} states`,
    ),
  );

  const body = el("div", `jump-target-body ${expanded ? "" : "is-collapsed"}`);
  states.forEach((state, index) => {
    body.appendChild(
      renderJumpTargetState(
        state,
        states.length > 1 ? index : null,
        previousState,
      ),
    );
  });

  header.addEventListener("click", () => {
    const collapsed = body.classList.toggle("is-collapsed");
    header.classList.toggle("is-expanded", !collapsed);
    header.setAttribute("aria-expanded", String(!collapsed));
  });

  const item = el("div", "jump-target-item");
  item.appendChild(header);
  item.appendChild(body);
  return item;
}

function renderJumpTargetState(state, stateIndex, previousState = null) {
  const wrap = el("div", "jump-target-state");

  if (stateIndex !== null) {
    wrap.appendChild(
      el("div", "jump-target-state-label muted", `State ${stateIndex + 1}`),
    );
  }

  if (state == null) {
    wrap.appendChild(emptyValue("unreachable", true));
    return wrap;
  }

  const grid = el("div", "jump-target-state-grid");

  [
    ["Stack", state.stack, previousState?.stack],
    ["Locals", state.locals, previousState?.locals],
    ["Call stack", state.call_stack, previousState?.call_stack],
    ["Globals", state.globals, previousState?.globals],
  ].forEach(([title, values, previousValues]) => {
    const section = el("div", "jump-target-state-section");
    section.appendChild(el("div", "jump-target-state-title", title));

    const valuesContainer = el("div", "values");
    renderValuesInto(valuesContainer, values, previousValues);
    section.appendChild(valuesContainer);

    grid.appendChild(section);
  });

  wrap.appendChild(grid);
  return wrap;
}

function getStepLabel(state) {
  switch (state.kind) {
    case "block_start":
      return `Block start · execution step ${state.id}`;

    case "block_end":
      return `Block end · execution step ${state.id}`;

    default:
      return `Execution step ${state.id}`;
  }
}

function renderValues(elementId, values, previousValues = null) {
  renderValuesInto($(elementId), values, previousValues);
}

function renderValuesInto(container, values, previousValues = null) {
  container.innerHTML = "";

  values = normalizeValues(values);
  previousValues = normalizeValues(previousValues);

  // `null` means there's no state at all here (e.g. the instruction
  // traps, returns, or is otherwise unreachable) — distinct from a
  // state that simply happens to be empty.
  if (values === null || values === undefined) {
    container.appendChild(emptyValue("no state", true));
    return;
  }

  if (values.length === 0) {
    const empty = emptyValue("empty");

    // If the previous state wasn't empty, the state changed.
    if (previousValues && previousValues.length > 0) {
      empty.classList.add("changed");
    }

    container.appendChild(empty);
    return;
  }

  values.forEach((value, index) => {
    const item = el("div", "value");

    // An entry from a printed map (`globals`) is bound to an index the
    // trace names explicitly, so show it; a purely positional value
    // (`stack`, `call_stack`) has no such name.
    if (value.key !== null) {
      item.appendChild(el("span", "value-key", value.key));
    }
    item.appendChild(el("span", "value-text", value.text));

    // The value's name in the context (see `highlightTerm`).
    if (value.term !== null) {
      item.dataset.term = value.term;
      item.appendChild(renderTermName(value.term));
    }

    const type = ["i32", "i64", "f32", "f64", "v128"].find((t) =>
      value.text.startsWith(t),
    );
    if (type) item.classList.add(`type-${type}`);

    /*
     * Highlight this value if it didn't exist before, or if it changed.
     * Keyed entries are matched by key rather than by position, so the
     * diff stays meaningful even when a binding appears or disappears
     * partway through the map.
     */
    const previousValue =
      value.key !== null
        ? previousValues?.find((previous) => previous.key === value.key)
        : previousValues?.[index];

    if (previousValues && previousValue?.text !== value.text) {
      item.classList.add(previousValue === undefined ? "added" : "changed");
    }

    container.appendChild(item);
  });
}

/* ------------------------------------------------------------------
 * Theme toggle
 * ------------------------------------------------------------------ */

const THEME_KEY = "owi-tracer-theme";

// The inline script in <head> already set the initial theme (to avoid
// a flash of the wrong theme); this just wires up the toggle button.
$("themeToggle").addEventListener("click", () => {
  const current = document.documentElement.dataset.theme;
  const next = current === "light" ? "dark" : "light";

  document.documentElement.dataset.theme = next;
  localStorage.setItem(THEME_KEY, next);
  $("prismTheme").href = `prism/prism-${next}.css`;
});

/* ------------------------------------------------------------------
 * Trace panel resizer
 * ------------------------------------------------------------------ */

const PANEL_WIDTH_KEY = "owi-tracer-panel-width";
const PANEL_WIDTH_MIN = 280;
const PANEL_WIDTH_MAX = 900;

// The inline script in <head> already restored a saved width (to avoid
// a flash of the default width); this just wires up dragging.
const panelResizer = $("panelResizer");

function setPanelWidth(width) {
  const clamped = Math.min(PANEL_WIDTH_MAX, Math.max(PANEL_WIDTH_MIN, width));
  document.documentElement.style.setProperty(
    "--trace-panel-width",
    `${clamped}px`,
  );
  localStorage.setItem(PANEL_WIDTH_KEY, String(clamped));
}

panelResizer.addEventListener("pointerdown", (event) => {
  panelResizer.setPointerCapture(event.pointerId);
  panelResizer.classList.add("is-dragging");

  const onMove = (moveEvent) => {
    const layoutLeft = panelResizer.parentElement.getBoundingClientRect().left;
    setPanelWidth(moveEvent.clientX - layoutLeft);
  };

  const onUp = () => {
    panelResizer.classList.remove("is-dragging");
    document.removeEventListener("pointermove", onMove);
    document.removeEventListener("pointerup", onUp);
  };

  document.addEventListener("pointermove", onMove);
  document.addEventListener("pointerup", onUp);
});

panelResizer.addEventListener("keydown", (event) => {
  const current = panelResizer.parentElement
    .querySelector(".trace-panel")
    .getBoundingClientRect().width;

  if (event.key === "ArrowLeft") {
    event.preventDefault();
    event.stopPropagation();
    setPanelWidth(current - 20);
  } else if (event.key === "ArrowRight") {
    event.preventDefault();
    event.stopPropagation();
    setPanelWidth(current + 20);
  }
});

/* ------------------------------------------------------------------
 * JSON file loading
 * ------------------------------------------------------------------ */

/*
 * Parses a trace file's text. Owi writes JSON Lines: a metadata line,
 * then one event per line (see abstract_trace.ml). Older traces are a
 * single JSON document instead, either `{ metadata, events }` or a bare
 * array of events.
 */
function parseTrace(text) {
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed) || Array.isArray(parsed?.events)) return parsed;
  } catch {
    // More than one JSON value: not a single document, so read it as lines.
  }

  const records = [];
  text.split("\n").forEach((line, i) => {
    if (line.trim() === "") return;

    try {
      records.push(JSON.parse(line));
    } catch (error) {
      throw new Error(`line ${i + 1}: ${error.message}`);
    }
  });

  // Only events have a `kind`; the metadata line doesn't.
  const hasMetadata = records.length > 0 && !records[0]?.kind;
  const events = hasMetadata ? records.slice(1) : records;

  if (hasMetadata && records[0]?.version === undefined) {
    throw new Error("this doesn't look like an Owi trace.");
  }

  return events;
}

function loadTrace(parsed) {
  const events = Array.isArray(parsed) ? parsed : parsed?.events;

  if (!Array.isArray(events)) {
    throw new Error(
      "The trace must be a JSON array, or an object with an `events` array.",
    );
  }

  trace = events;
  traceTree = buildTree(trace);
  selected = 0;
  tabModeBlocks = new Set();
  activeLoopTabs = new Map();

  // All blocks start collapsed; selecting a step inside one (see the
  // initial `selectState(0)` below) expands just its ancestor chain.
  collapsedBlocks = new Set(
    trace.flatMap((state, index) => (state.kind === "block_start" ? [index] : [])),
  );

  renderList();
  collectDefinitions();

  if (trace.length > 0) {
    selectState(0);
  } else {
    $("emptyState").classList.remove("is-hidden");
    $("details").classList.add("is-hidden");
  }
}

$("fileInput").addEventListener("change", async (event) => {
  const file = event.target.files[0];

  if (!file) {
    return;
  }

  try {
    loadTrace(parseTrace(await file.text()));
  } catch (error) {
    $("traceList").innerHTML = `
      <div class="error">
        Could not load trace: ${escapeHtml(error.message)}
      </div>
    `;
  }
});

/* ------------------------------------------------------------------
 * Initial render
 * ------------------------------------------------------------------ */

const embeddedTrace = $("embedded-trace");

if (embeddedTrace) {
  try {
    loadTrace(parseTrace(embeddedTrace.textContent));
  } catch (error) {
    $("traceList").innerHTML = `
      <div class="error">
        Could not load embedded trace: ${escapeHtml(error.message)}
      </div>
    `;
  }
} else {
  renderList();

  if (trace.length > 0) {
    selectState(0);
  }
}

/* ------------------------------------------------------------------
 * Keyboard navigation
 * ------------------------------------------------------------------ */

document.addEventListener("keydown", (event) => {
  // Don't intercept keyboard input while interacting with form controls.
  const target = event.target;

  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    target.isContentEditable
  ) {
    return;
  }

  if (trace.length === 0) {
    return;
  }

  let nextIndex = selected;

  switch (event.key) {
    /*
     * Previous / next execution trace entry.
     */
    case "ArrowUp":
      nextIndex = Math.max(0, selected - 1);
      break;

    case "ArrowDown":
      nextIndex = Math.min(trace.length - 1, selected + 1);
      break;

    /*
     * Previous / next block.
     *
     * A block is identified by its `block_start` entry.
     */
    case "ArrowLeft":
      nextIndex = findPreviousBlock(selected);
      break;

    case "ArrowRight":
      nextIndex = findNextBlock(selected);
      break;

    /*
     * Expand/collapse the block currently selected (mirrors clicking
     * its block-start icon).
     */
    case "Enter":
      // Focused iteration tabs and details buttons handle their own Enter.
      if (target.closest?.(".loop-tab, .details-panel button")) return;

      if (trace[selected].kind === "block_start") {
        event.preventDefault();
        toggleBlock(selected);
      }
      return;

    default:
      return;
  }

  event.preventDefault();

  if (nextIndex !== selected) {
    selectState(nextIndex);

    const row = findRow(nextIndex);

    if (row) {
      row.scrollIntoView({
        behavior: "smooth",
        block: "nearest",
      });
    }
  }
});

function findPreviousBlock(index) {
  for (let i = index - 1; i >= 0; i--) {
    if (trace[i].kind === "block_start") {
      return i;
    }
  }

  return index;
}

function findNextBlock(index) {
  for (let i = index + 1; i < trace.length; i++) {
    if (trace[i].kind === "block_start") {
      return i;
    }
  }

  return index;
}
