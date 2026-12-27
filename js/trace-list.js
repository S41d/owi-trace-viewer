/*
 * The execution trace on the left: rows, blocks and loop iteration tabs.
 *
 * Capitalized functions are VanJS components: they return elements.
 */

/*
 * Indices (into `trace`) of block_start rows whose children are
 * currently collapsed/hidden.
 */
let collapsedBlocks = new Set();

/*
 * Per-block loop-iteration tab view: a block's fixpoint iterations are
 * rendered as a tab strip inside that block (see `LoopTabs`) when
 * the block's own toggle button is active, instead of the plain rows.
 * Active for every loop when a trace is loaded.
 */
let tabModeBlocks = new Set();

/*
 * Map of block_start trace index -> position of the iteration tab that's
 * open in that block, so it stays open while the selection is elsewhere.
 */
let activeLoopTabs = new Map();

/*
 * Map of trace index -> its row, for the rows currently in the list.
 */
let rowsByIndex = new Map();

/*
 * Longer lists of rows are split into groups of this size, which are only
 * laid out when in view (see `.row-group`).
 */
const ROW_GROUP_SIZE = 100;

/*
 * The contents of a block in loop-tab mode: one tab per fixpoint
 * iteration, with only the open iteration's rows below the tab bar.
 */
function LoopTabs(blockNode) {
  const blockIndex = blockNode.start.index;
  const widenCount = blockWidens[blockIndex].length;
  const iterations = splitIterations(blockNode.children);

  // The tab holding the selection always wins, so that the selected row
  // is visible; otherwise stay on whichever tab was open last.
  const selectedTab = iterations.findIndex((iteration) =>
    iteration.nodes.some((node) => nodeContains(node, selected)),
  );
  const activeTab =
    selectedTab !== -1 ? selectedTab : (activeLoopTabs.get(blockIndex) ?? 0);
  activeLoopTabs.set(blockIndex, activeTab);

  return div(
    { class: "loop-tab-group" },
    div(
      { class: "loop-tab-group-header" },
      `Loop · ${widenCount} iteration${widenCount === 1 ? "" : "s"}`,
    ),
    div(
      {
        class: "loop-tab-bar",
        // What its width depends on (see style.css).
        style: `--tabs: ${iterations.length}; --depth: ${blockAncestors[blockIndex].length + 1}`,
      },
      iterations.map((iteration, position) =>
        LoopTab(iteration, position === activeTab),
      ),
    ),
    div(
      { class: "loop-tab-rows" },
      div({ class: "loop-tab-page" }, Rows(iterations[activeTab].nodes)),
    ),
  );
}

function LoopTab({ label, nodes, widen }, isActive) {
  // Opening an iteration selects its widen event, which is where the
  // details panel shows what was merged and whether it converged.
  const first = nodes[0].type === "step" ? nodes[0].index : nodes[0].start.index;
  const target = widen ? widen.index : first;

  const status = { true: "converged", false: "iterating" };
  const title = widen
    ? `${status[widen.state.converged] ?? "widen"} · step #${widen.state.id}`
    : "";

  return button(
    {
      type: "button",
      class: classes("loop-tab", isActive && "active"),
      title,
      "aria-pressed": String(isActive),
      "data-index": target,
      onclick: () => {
        selectState(target);
        // Switching tabs re-renders the list; keep keyboard focus here.
        document
          .querySelector(`.loop-tab[data-index="${target}"]`)
          ?.focus({ preventScroll: true });
      },
    },
    span({ class: "loop-tab-label" }, label),
  );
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
  animateList(renderList);
}

function renderList() {
  visibilityObserver.disconnect();
  rowsByIndex = new Map();

  // A single wrapper around the whole tree (rather than rendering rows
  // straight into `#traceList`) so its width can intrinsically size to
  // whatever the deepest/longest row actually needs (see `.trace-tree`
  // in style.css). Every row's own `width: 100%` then cascades down
  // from that, which is what keeps each row's right-aligned badges/id
  // anchored at the same edge regardless of nesting depth, instead of
  // each row separately deciding how wide it needs to be.
  $("traceList").replaceChildren(div({ class: "trace-tree" }, Rows(traceTree)));
  highlightVisibleRows();

  $("stepCount").textContent = `${trace.length} steps`;
  $("stepCount").title = isLongTrace()
    ? `Syntax highlighting is off for traces over ${LONG_TRACE_LENGTH} steps`
    : "";
}

/*
 * The rows for a list of tree nodes. Blocks have their start row, then a
 * dedicated <div class="block-children"> holding (recursively) everything
 * inside the block, then their end row. That wrapper div is what gives us
 * indent guides (via CSS). A collapsed block's is left empty: its rows are
 * only created once it's opened.
 */
function Rows(nodes) {
  // Long lists are split into groups, which the browser can skip as a whole
  // while they're out of view (see `.row-group`).
  if (nodes.length > ROW_GROUP_SIZE) {
    const groups = [];
    for (let i = 0; i < nodes.length; i += ROW_GROUP_SIZE) {
      groups.push(
        div({ class: "row-group" }, Rows(nodes.slice(i, i + ROW_GROUP_SIZE))),
      );
    }
    return groups;
  }

  return nodes.flatMap((node) => {
    if (node.type === "step") return [Row(node.state, node.index)];

    const { start, end } = node;
    return [
      Row(start.state, start.index),
      div(
        {
          class: classes(
            "block-children",
            collapsedBlocks.has(start.index) && "is-collapsed",
          ),
          "data-block-index": start.index,
        },
        BlockGuide(start.index),
        div({ class: "block-children-inner" }, BlockContents(node)),
      ),
      ...(end ? [Row(end.state, end.index)] : []),
    ];
  });
}

/*
 * The clickable area around a block's indent guide, which closes the block.
 * For the mouse only: the start row's chevron does the same by keyboard.
 */
function BlockGuide(blockIndex) {
  return div({
    class: "block-guide",
    title: "Collapse block",
    onclick: () => {
      toggleBlock(blockIndex);
      // From far down a long block, its start row can be out of view.
      findRow(blockIndex)?.scrollIntoView({ block: "nearest" });
      highlightVisibleRows();
    },
  });
}

function BlockContents(node) {
  const { index } = node.start;
  if (collapsedBlocks.has(index)) return null;
  return tabModeBlocks.has(index) ? LoopTabs(node) : Rows(node.children);
}

function Row(state, index) {
  const isWast = isWastEvent(state);
  const outcome = isWast ? assertOutcome(index, state) : undefined;

  // The block that double-clicking this row opens or closes, mirroring a
  // click on the chevron of the block's start row.
  const block = state.kind === "block_start" ? index : blockEndStart[index];

  const row = button(
    {
      class: classes(
        "trace-row",
        `kind-${state.kind}`,
        index === selected && "active",
      ),
      "data-index": index,
      onclick: () => selectState(index),
      ondblclick: () => block !== undefined && toggleBlock(block),
    },
    span(
      { class: "row-content" },
      KindIcon(state.kind, index),
      outcome === "ok" ? TestPassBadge() : null,
      highlightWasmWhenVisible(
        code({ class: "instr" }),
        isWast ? wastDisplayCmd(index, state) : state.instr,
      ),
      // Badges + the step id are grouped into one sticky trailing element
      // (see .row-end in style.css) so they stay reachable and aligned at
      // the right edge of the visible list regardless of how far a deeply
      // nested/long row extends off-screen.
      span(
        { class: "row-end" },
        blockWidens[index] ? LoopToggle(index) : null,
        outcome !== undefined && outcome !== "ok"
          ? TestResultBadge(outcome)
          : null,
        state.kind === "join" || state.kind === "widen" ? KindBadge(state) : null,
        !isWast && state.warnings?.length > 0
          ? WarningBadge(state.warnings)
          : null,
        StepId(state),
      ),
    ),
  );

  rowsByIndex.set(index, row);
  return row;
}

/*
 * The step number, as in the details panel. Not `instr_id`, which names
 * the instruction in the program and so repeats on every loop iteration.
 */
function StepId(state) {
  const instrId = isWastEvent(state) ? "" : ` · instr_id ${state.instr_id}`;
  return span(
    { class: "row-step-id", title: `Step ${state.id}${instrId}` },
    `#${state.id}`,
  );
}

/*
 * A button inside a row. A <span role="button"> rather than a real
 * <button>: the row itself is already a <button>, and nesting interactive
 * controls is invalid HTML that browsers render/focus inconsistently.
 */
function InnerButton({ onactivate, ...props }, ...children) {
  const activate = (event) => {
    // Don't also trigger the row's own click (which selects it).
    event.stopPropagation();
    event.preventDefault();
    onactivate();
  };

  return span(
    {
      ...props,
      role: "button",
      tabindex: "0",
      onclick: activate,
      // Two quick clicks are just that, not the row's double click as well.
      ondblclick: (event) => event.stopPropagation(),
      onkeydown: (event) => {
        if (event.key === "Enter" || event.key === " ") activate(event);
      },
    },
    ...children,
  );
}

function LoopToggle(blockIndex) {
  const isActive = tabModeBlocks.has(blockIndex);

  return InnerButton(
    {
      class: classes("loop-toggle", isActive && "is-active"),
      title: "Show loop fixpoint iterations as tabs",
      "aria-pressed": String(isActive),
      onactivate: () => toggleLoopTabs(blockIndex),
    },
    "Loop tabs",
  );
}

/*
 * A short badge for a wast event whose `test_res` isn't "ok" — either
 * a plain failure string or a `{expected, got}` mismatch.
 */
function TestResultBadge(testRes) {
  const title =
    testRes && typeof testRes === "object"
      ? `expected: ${testRes.expected}\ngot: ${testRes.got}`
      : String(testRes);
  return span({ class: "badge badge-fail row-badge", title }, "fail");
}

/*
 * A check-mark badge for a wast event whose assertion passed
 * (`assertOutcome` returned "ok").
 */
function TestPassBadge() {
  return span({ class: "badge badge-pass row-badge", title: "passed" }, "✓");
}

function WarningBadge(warnings) {
  return span(
    { class: "badge badge-warning row-badge", title: warnings.join("\n") },
    "warning",
  );
}

/*
 * A short badge next to the instruction text for "join" (branches
 * merging back together) and "widen" (a loop fixpoint iteration) rows
 * — the two abstract-interpreter-specific events that would otherwise
 * be indistinguishable from a plain step at a glance.
 */
function KindBadge(state) {
  let text = "join";
  if (state.kind === "widen") {
    text =
      state.converged === true
        ? "widen · converged"
        : state.converged === false
          ? "widen · iterating"
          : "widen";
  }

  return span({ class: `badge row-badge badge-${state.kind}` }, text);
}

/*
 * Blocks have a CSS-drawn triangle, rotated when expanded and mirrored on
 * the end row, rather than different glyphs (▶/▼/◀), which render at
 * inconsistent sizes/baselines across fonts/platforms.
 */
function KindIcon(kind, index) {
  switch (kind) {
    case "block_start": {
      const collapsed = collapsedBlocks.has(index);
      return InnerButton(
        {
          class: classes("kind-icon block-start-icon", !collapsed && "is-expanded"),
          title: collapsed ? "Expand block" : "Collapse block",
          "aria-expanded": String(!collapsed),
          onactivate: () => toggleBlock(index),
        },
        span({ class: "chevron" }),
      );
    }

    case "block_end":
      return span(
        { class: "kind-icon block-end-icon" },
        span({ class: "chevron" }),
      );

    case "join":
    case "widen":
      return span(
        { class: "kind-icon" },
        span({ class: `kind-dot ${kind}-dot` }),
      );

    default:
      return span();
  }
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

  animateBlock(startIndex, renderList);
}

/*
 * Highlights the rows in view right away. `visibilityObserver` would get to
 * them too, but only after they've been drawn once without colors, which
 * shows as a flash whenever the list is rebuilt.
 */
function highlightVisibleRows() {
  if (isLongTrace()) return;
  visibleRows(HIGHLIGHT_MARGIN).forEach((row) => {
    highlightNow(row.querySelector(".instr"));
  });
}

/*
 * The rows in view, or at most `margin` pixels out of it.
 */
function visibleRows(margin = 0) {
  const rows = [...rowsByIndex.values()];
  const { top, bottom } = $("traceList").getBoundingClientRect();

  // Rows are in the order they're shown, so search for the first visible one.
  let first = 0;
  let end = rows.length;
  while (first < end) {
    const middle = (first + end) >> 1;
    const isAbove = rows[middle].getBoundingClientRect().bottom < top - margin;
    if (isAbove) first = middle + 1;
    else end = middle;
  }

  let last = first;
  while (
    last < rows.length &&
    rows[last].getBoundingClientRect().top <= bottom + margin
  ) {
    last++;
  }

  return rows.slice(first, last);
}

function findRow(index) {
  return rowsByIndex.get(index);
}

/*
 * Marks the trace rows behind a highlighted term: the step that computed it,
 * the steps that computed its operands, and the instructions that use it.
 * Only direct links, so that a long chain doesn't light up the whole list.
 * Rows that aren't shown (a collapsed block, another tab) are left alone.
 */
function markInstructions(term) {
  const marks = [
    "marks-origin",
    "marks-dependency",
    "marks-user",
    "marks-changed",
  ];
  document
    .querySelectorAll(marks.map((mark) => `.trace-row.${mark}`).join(", "))
    .forEach((row) => row.classList.remove(...marks));

  const producer = producerOf(term, selected);
  if (producer === undefined) return;

  findRow(producer)?.classList.add("marks-origin");
  (termDefinitions.get(term)?.operands ?? []).forEach((operand) => {
    findRow(producerOf(operand, producer))?.classList.add("marks-dependency");
  });
  stepsFor(termConsumers, term, selected).forEach((consumer) => {
    findRow(consumer)?.classList.add("marks-user");
  });
  stepsFor(termChanges, term, selected).forEach((step) => {
    findRow(step)?.classList.add("marks-changed");
  });
}
