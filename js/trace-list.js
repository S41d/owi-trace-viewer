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
 * The pinned blocks, by the index of their start row, from the outermost in:
 * each is inside the one before. Their start rows stay at the top of the list,
 * followed by only what's in the innermost one. What's around them is hidden,
 * and its indentation with it.
 */
let pinnedBlocks = [];

/*
 * How far the list was scrolled sideways when each of them was pinned, to go
 * back there afterwards.
 */
let scrolledWhenPinned = new Map();

/*
 * Whether the pinned blocks leave a step to be seen. It can still be in a closed
 * block, or in an iteration whose tab isn't open.
 */
function isLeftByPins(index) {
  if (pinnedBlocks.length === 0 || pinnedBlocks.includes(index)) return true;
  return isInBlock(index, pinnedBlocks.at(-1));
}

/*
 * Whether a step is in a block. Its own start and end rows count.
 */
function isInBlock(index, block) {
  return (
    index === block ||
    blockEndStart[index] === block ||
    (blockAncestors[index] ?? []).includes(block)
  );
}

/*
 * The next pinned block inside this one, if any: all that's shown of it then.
 */
function pinnedInside(block) {
  return pinnedBlocks.find((pinned) => blockAncestors[pinned].includes(block));
}

/*
 * The blocks around a pinned one that are hidden, from the outermost in: those
 * between it and the pinned block before it, or all of them if it's the first.
 */
function hiddenAround(pinned) {
  const ancestors = blockAncestors[pinned];
  return ancestors.slice(ancestors.findLastIndex(isLeftByPins) + 1);
}

/*
 * A loop's iterations, and the position of the one whose tab is open.
 */
function loopIterations(blockNode) {
  const blockIndex = blockNode.start.index;
  const iterations = splitIterations(blockNode.children);

  // The tab holding the selection always wins, so that the selected row
  // is visible; otherwise stay on whichever tab was open last.
  const selectedTab = iterations.findIndex((iteration) =>
    iteration.nodes.some((node) => nodeContains(node, selected)),
  );
  const activeTab =
    selectedTab !== -1 ? selectedTab : (activeLoopTabs.get(blockIndex) ?? 0);

  return { iterations, activeTab };
}

/*
 * What a loop's start row says about its iterations: which one is open, for
 * it to stay in view with the row, or else how many there are.
 */
function iterationNote(blockNode) {
  const { index } = blockNode.start;
  if (!blockWidens[index]) return null;

  const { iterations, activeTab } = loopIterations(blockNode);
  // Without what comes after the fixpoint, if that has a tab.
  const count = iterations.filter(({ isAfter }) => !isAfter).length;

  if (tabModeBlocks.has(index) && !collapsedBlocks.has(index)) {
    const { label, isAfter } = iterations[activeTab];
    return isAfter ? label : `${label} of ${count}`;
  }
  return `${count} iteration${count === 1 ? "" : "s"}`;
}

/*
 * The contents of a block in loop-tab mode: one tab per fixpoint
 * iteration, with only the open iteration's rows below the tab bar.
 */
function LoopTabs(blockNode, pins) {
  const blockIndex = blockNode.start.index;
  const { iterations, activeTab } = loopIterations(blockNode);
  activeLoopTabs.set(blockIndex, activeTab);

  return div(
    { class: "loop-tab-group" },
    div(
      {
        class: "loop-tab-bar",
        // What its width depends on (see style.css).
        style: `--tabs: ${iterations.length}; --depth: ${shownDepth(blockIndex) + 1}`,
      },
      iterations.map((iteration, position) =>
        LoopTab(iteration, position === activeTab),
      ),
    ),
    div(
      { class: "loop-tab-rows" },
      div({ class: "loop-tab-page" }, Rows(iterations[activeTab].nodes, pins)),
    ),
  );
}

/*
 * How many blocks around this one are shown, and so how far it's indented.
 */
function shownDepth(block) {
  return blockAncestors[block].filter(isLeftByPins).length;
}

function LoopTab({ label, nodes, widen }, isActive) {
  // Opening an iteration selects its widen event, which is where the
  // details panel shows what was merged and whether it converged.
  const first = nodes[0].type === "step" ? nodes[0].index : nodes[0].start.index;
  const target = widen ? widen.index : first;

  const title = widen ? `${eventName(widen.state)} · #${widen.state.id}` : "";

  return button(
    {
      type: "button",
      class: classes("loop-tab", isActive && "active"),
      title,
      "aria-pressed": String(isActive),
      "data-index": target,
      onclick: () => {
        selectState(target);
        // That creates the tabs again; keep keyboard focus here.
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
  animateList(() => updateBlock(blockIndex));
}

/*
 * Creates the whole list. Only for another trace or other pinned blocks: what
 * else changes in it is updated in place (see `updateBlock`).
 */
function renderList() {
  visibilityObserver.disconnect();
  rowsByIndex = new Map();

  // A single wrapper around the whole tree, which `animateBlock` can move.
  const nodes =
    pinnedBlocks.length > 0 ? [blockNodes[pinnedBlocks[0]]] : traceTree;
  $("traceList").replaceChildren(div({ class: "trace-tree" }, Rows(nodes)));
  markScopes();
  highlightVisibleRows();

  $("traceLegend").classList.toggle("is-hidden", trace.length === 0);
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
 *
 * Each block has an element around all of that, which is as far as its start
 * row stays pinned. `pins` is how many rows around these are.
 */
function Rows(nodes, pins = 0) {
  // Long lists are split into groups, which the browser can skip as a whole
  // while they're out of view (see `.row-group`).
  if (nodes.length > ROW_GROUP_SIZE) {
    const groups = [];
    for (let i = 0; i < nodes.length; i += ROW_GROUP_SIZE) {
      groups.push(
        div({ class: "row-group" }, Rows(nodes.slice(i, i + ROW_GROUP_SIZE), pins)),
      );
    }
    return groups;
  }

  return nodes.flatMap((node) => {
    if (node.type === "step") return [Row(node.state, node.index)];

    const { start, end } = node;
    return [
      div(
        { class: "trace-block" },
        Row(start.state, start.index, {
          isPinned: pinnedBlocks.includes(start.index),
          note: iterationNote(node),
        }),
        BlockChildren(node, pins),
        end && pinnedInside(start.index) === undefined
          ? Row(end.state, end.index)
          : null,
      ),
    ];
  });
}

/*
 * What's between a block's start and end rows.
 */
function BlockChildren(node, pins) {
  const { index } = node.start;
  const innerPins = pins + (pinnedBlocks.includes(index) ? 1 : 0);

  return div(
    {
      class: classes(
        "block-children",
        collapsedBlocks.has(index) && "is-collapsed",
        hasHiddenLevels(index) && "has-hidden-levels",
      ),
      style: `--pins: ${innerPins}`,
      "data-block-index": index,
    },
    BlockGuide(index),
    div({ class: "block-children-inner" }, BlockContents(node, innerPins)),
  );
}

/*
 * Whether the pinned block that's shown in this one isn't directly in it.
 */
function hasHiddenLevels(block) {
  const pinned = pinnedInside(block);
  return pinned !== undefined && hiddenAround(pinned).length > 0;
}

/*
 * Shows a block as it is now, after it was opened or closed or went to another
 * iteration. Only its own contents are created again. All the other rows stay,
 * along with whatever they're in the middle of.
 */
function updateBlock(blockIndex) {
  const row = findRow(blockIndex);
  const node = blockNodes[blockIndex];
  const around = row.parentElement.closest(".block-children");
  const pins = Number(around?.style.getPropertyValue("--pins") ?? 0);

  keepScrollPosition();
  keepWidth();

  // The rows stay in order in the map, which `visibleRows` counts on.
  const end = blockStartEnd[blockIndex] ?? trace.length;
  const before = [];
  const after = [];
  rowsByIndex.forEach((other, index) => {
    if (index <= blockIndex) before.push([index, other]);
    else if (index >= end) after.push([index, other]);
    else visibilityObserver.unobserve(other.querySelector(".instr"));
  });
  rowsByIndex = new Map(before);
  row.nextElementSibling.replaceWith(BlockChildren(node, pins));
  after.forEach(([index, other]) => rowsByIndex.set(index, other));

  updateStartRow(row, node);
  markScopes();
  highlightVisibleRows();
}

/*
 * What a block's start row shows about the block, which is all that changes in
 * it.
 */
function updateStartRow(row, node) {
  const { index } = node.start;
  const isOpen = !collapsedBlocks.has(index);

  const arrow = row.querySelector(".block-start-arrow");
  arrow.classList.toggle("is-expanded", isOpen);
  arrow.title = isOpen ? "Collapse" : "Expand";
  arrow.setAttribute("aria-expanded", String(isOpen));

  const note = row.querySelector(".row-note");
  if (note) note.textContent = iterationNote(node);

  const toggle = row.querySelector(".loop-toggle");
  if (toggle) {
    const isActive = tabModeBlocks.has(index);
    toggle.classList.toggle("is-active", isActive);
    toggle.setAttribute("aria-pressed", String(isActive));
  }
}

/*
 * Keeps the browser from scrolling the list to make up for rows that were added
 * or removed: the animations already do.
 */
let scrollPositionTimer;

function keepScrollPosition() {
  const { style } = $("traceList");
  style.overflowAnchor = "none";
  clearTimeout(scrollPositionTimer);
  scrollPositionTimer = setTimeout(
    () => (style.overflowAnchor = ""),
    MOTION.duration + 100,
  );
}

/*
 * Keeps the list at least as wide as it's scrolled sideways. Closing a block
 * with its longest rows would otherwise make the list jump back to the left.
 * The extra width goes away as the list is scrolled back.
 */
function keepWidth() {
  const list = $("traceList");
  const tree = list.firstElementChild;
  if (!tree) return;

  const { paddingLeft } = getComputedStyle(list);
  const width = list.scrollLeft + list.clientWidth - parseFloat(paddingLeft);
  tree.style.minWidth = list.scrollLeft > 0 ? `max(100%, ${width}px)` : "";
}

let scrolledSideways = 0;

$("traceList").addEventListener(
  "scroll",
  () => {
    const { scrollLeft, firstElementChild } = $("traceList");
    if (scrollLeft < scrolledSideways && firstElementChild?.style.minWidth) {
      keepWidth();
    }
    scrolledSideways = scrollLeft;
  },
  { passive: true },
);

/*
 * The clickable area around a block's indent guide, which closes the block.
 * For the mouse only: the start row's chevron does the same by keyboard.
 */
function BlockGuide(blockIndex) {
  return div({
    class: "block-guide",
    title: "Collapse",
    onclick: () => toggleBlock(blockIndex),
  });
}

function BlockContents(node, pins) {
  const { index } = node.start;
  if (collapsedBlocks.has(index)) return null;

  const pinned = pinnedInside(index);
  if (pinned !== undefined) return Rows([blockNodes[pinned]], pins);

  return tabModeBlocks.has(index) ? LoopTabs(node, pins) : Rows(node.children, pins);
}

/*
 * `note` is a short text next to the instruction.
 */
function Row(state, index, { isPinned = false, note = null } = {}) {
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
        isAnalysisEvent(state) && "is-event",
        state.converged === true && "is-converged",
        index === selected && "active",
        isPinned && "is-pinned",
      ),
      "data-index": index,
      onclick: () => {
        selectState(index);
        scrollToPinned(index);
      },
      ondblclick: () => block !== undefined && toggleBlock(block),
    },
    span(
      { class: "row-content" },
      isPinned ? HiddenLevels(index) : null,
      isAnalysisEvent(state) ? EventLabel(state) : null,
      outcome === "ok" ? TestPassBadge() : null,
      highlightWasmWhenVisible(
        code({ class: "instr" }),
        isWast ? wastDisplayCmd(index, state) : state.instr,
      ),
      BlockArrow(state, index),
      note !== null ? span({ class: "row-note" }, note) : null,
      // Badges + the step id, at the right edge of the list.
      span(
        { class: "row-end" },
        blockWidens[index] ? LoopToggle(index) : null,
        state.kind === "block_start" ? PinToggle(index, isPinned) : null,
        outcome !== undefined && outcome !== "ok"
          ? TestResultBadge(outcome)
          : null,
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
 * Marks the innermost open block that the selected step is in. A block's
 * start and end rows count as in it, unless it's closed: there's nothing to
 * see of it then, so it's the one around.
 *
 * On a branch, also marks the blocks it can jump to.
 */
function markScopes() {
  document
    .querySelector(".trace-block.is-active-scope")
    ?.classList.remove("is-active-scope");
  markJumpTargets([]);

  if (!trace[selected]) return;
  const own =
    trace[selected].kind === "block_start" ? selected : blockEndStart[selected];
  const scope =
    own !== undefined && !collapsedBlocks.has(own)
      ? own
      : blockAncestors[selected]?.at(-1);

  findRow(scope)?.parentElement.classList.add("is-active-scope");
  markJumpTargets(branchTargets(selected));
}

/*
 * Marks these blocks, given by their start indices, as where a jump leads,
 * instead of the ones that were.
 */
function markJumpTargets(blocks) {
  document
    .querySelectorAll(".trace-block.is-jump-target")
    .forEach((block) => block.classList.remove("is-jump-target"));
  blocks.forEach((block) => {
    findRow(block)?.parentElement.classList.add("is-jump-target");
  });
}

/*
 * The step number, as in the details panel. Not `instr_id`, which names
 * the instruction in the program and so repeats on every loop iteration.
 */
function StepId(state) {
  const instrId = isWastEvent(state) ? "" : ` · instr_id ${state.instr_id}`;
  return span(
    { class: "row-step-id", title: `Step ${state.id}${instrId}` },
    stepIdText(state),
  );
}

function stepIdText(state) {
  return `#${state.id}`;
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
    "Tabs",
  );
}

function PinToggle(blockIndex, isPinned) {
  return InnerButton(
    {
      class: classes("pin-toggle", isPinned && "is-active"),
      title: isPinned
        ? "Unpin, and show what's around it again"
        : "Pin to the top, and hide everything around it",
      "aria-label": isPinned ? "Unpin" : "Pin",
      "aria-pressed": String(isPinned),
      onactivate: () => togglePin(blockIndex),
    },
    span({ class: "pin-icon" }),
  );
}

/*
 * In front of a pinned block's name: how many blocks are hidden between it and
 * what's above it in the list. Nothing if it's directly in that.
 */
function HiddenLevels(pinned) {
  const hidden = hiddenAround(pinned);
  if (hidden.length === 0) return null;

  const names = hidden.map((block) => `${trace[block].instr}  #${trace[block].id}`);
  const title = [
    `${hidden.length} hidden scope${hidden.length === 1 ? "" : "s"} around this one:`,
    ...names,
  ].join("\n");
  return span({ class: "hidden-levels", title }, `⋯ ${hidden.length}`);
}

/*
 * Pins a block, or unpins it. The list slides along as a whole.
 */
function togglePin(block) {
  const list = $("traceList");
  const isPinning = !pinnedBlocks.includes(block);
  const hadFocus = findRow(block).contains(document.activeElement);
  const before = findRow(block).getBoundingClientRect();

  settleList();
  if (isPinning) {
    scrolledWhenPinned.set(block, list.scrollLeft);
    collapsedBlocks.delete(block);
    // Only what's in the innermost one can be pinned, so it goes last.
    pinnedBlocks = [...pinnedBlocks, block];
    renderList();
    list.scrollTo(0, 0);
  } else {
    unpin(block);
  }

  const after = findRow(block)?.getBoundingClientRect();
  if (after && canAnimate()) {
    slideFrom(
      list.firstElementChild,
      before.left - after.left,
      isPinning ? before.top - after.top : 0,
    );
  }

  // The selected step is hidden now, or the loop around the block is showing
  // another iteration.
  if (!isLeftByPins(selected) || !findRow(block)) {
    selectState(block);
    scrollToRow(findRow(block));
  }
  if (hadFocus) {
    findRow(block)?.querySelector(".pin-toggle").focus({ preventScroll: true });
  }
}

function unpin(block) {
  const list = $("traceList");
  const wasInnermost = pinnedBlocks.at(-1) === block;
  const { left } = findRow(block).getBoundingClientRect();

  keepRowInPlace(block, () => {
    pinnedBlocks = pinnedBlocks.filter((pinned) => pinned !== block);
    renderList();
  });

  if (!wasInnermost || !findRow(block)) return;
  list.scrollLeft = scrolledWhenPinned.get(block);
  // That was without what's around the pinned blocks, if it was pinned inside
  // another one that no longer is.
  const moved = findRow(block).getBoundingClientRect().left - left;
  if (moved > list.clientWidth / 2) list.scrollLeft += moved;
}

/*
 * Runs `update`, which creates the list again, then scrolls it up or down for
 * a block to be where it was. If it's pinned and scrolled by, the first row of
 * its contents in view is.
 */
function keepRowInPlace(block, update) {
  const list = $("traceList");
  const isInPlace = (row) => row.getBoundingClientRect().top - rowTop(row) < 1;
  const row = [findRow(block), ...visibleRows()].find(isInPlace);
  const index = Number((row ?? findRow(block)).dataset.index);
  const before = (row ?? findRow(block)).getBoundingClientRect().top;

  update();
  // Twice, as what comes into view can turn out taller than it was taken for.
  for (let i = 0; i < 2; i++) {
    const after = findRow(index)?.getBoundingClientRect().top ?? before;
    list.scrollTop += after - before;
  }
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

/*
 * An icon rather than a badge with text, to stand out from the ones for joins
 * and widens. What the warnings say is in the tooltip and the details.
 */
function WarningBadge(warnings) {
  const title = warnings.join("\n");
  return span({
    class: "warning-icon",
    role: "img",
    title,
    "aria-label": `Warning: ${title}`,
  });
}

/*
 * The name of a "join" (branches merging back together) or "widen" (the end
 * of a loop's fixpoint iteration) row. These are steps of the analysis, not
 * instructions, so they don't look like code: they start with the operator's
 * usual symbol and name, and the instruction they belong to comes second.
 */
function EventLabel(state) {
  const { symbol } = ANALYSIS_EVENTS[state.kind];
  return span(
    { class: "event-label" },
    span({ class: "event-symbol", "aria-hidden": "true" }, symbol),
    eventName(state),
  );
}

/*
 * The arrow after the name of a block's start or end row. It's a CSS-drawn
 * triangle, rotated when expanded and mirrored on the end row, rather than
 * different glyphs (▶/▼/◀), which render at inconsistent sizes/baselines
 * across fonts/platforms.
 */
function BlockArrow(state, index) {
  // How much room the step id takes, to stay next to it in a row that's
  // longer than the list is wide (see style.css).
  const style = `--id-length: ${stepIdText(state).length}`;

  if (state.kind === "block_end") {
    return span(
      { class: "block-arrow block-end-arrow", style },
      span({ class: "chevron" }),
    );
  }
  if (state.kind !== "block_start") return null;

  const collapsed = collapsedBlocks.has(index);
  return InnerButton(
    {
      class: classes("block-arrow block-start-arrow", !collapsed && "is-expanded"),
      style,
      title: collapsed ? "Expand" : "Collapse",
      "aria-expanded": String(!collapsed),
      onactivate: () => toggleBlock(index),
    },
    span({ class: "chevron" }),
  );
}

/*
 * Shows or hides the contents of a block.
 */
function toggleBlock(startIndex) {
  if (collapsedBlocks.has(startIndex)) {
    collapsedBlocks.delete(startIndex);
  } else {
    collapsedBlocks.add(startIndex);
  }

  animateBlock(startIndex, () => {
    updateBlock(startIndex);
    // From far down a long block, its start row is only in view while pinned.
    scrollToRow(findRow(startIndex));
    highlightVisibleRows();
  });
}

/*
 * Where a row is in the list, or would be if it weren't pinned.
 */
function rowTop(row) {
  const isPinned = row.classList.contains("is-pinned");
  return (isPinned ? row.parentElement : row).getBoundingClientRect().top;
}

/*
 * Scrolls the list up or down to have this element in view, or at the top.
 * Unlike `scrollIntoView`, never sideways: that's only done by hand.
 */
function scrollToRow(element, { block = "nearest", behavior = "auto" } = {}) {
  if (!element) return;
  const list = $("traceList");
  const { top, bottom } = element.getBoundingClientRect();
  const listTop = list.getBoundingClientRect().top;
  const margin = parseFloat(getComputedStyle(element).scrollMarginTop) || 0;

  const above = top - margin - listTop;
  const below = bottom - (listTop + list.clientHeight);
  let distance = 0;
  if (block === "start" || above < 0) distance = above;
  else if (below > 0) distance = Math.min(below, above);

  if (distance !== 0) list.scrollBy({ top: distance, behavior });
}

/*
 * Goes to a row's own place, if it's in view only because it's pinned.
 */
function scrollToPinned(index) {
  const row = findRow(index);
  if (!row || row.getBoundingClientRect().top - rowTop(row) < 1) return;
  scrollToRow(row.parentElement, {
    behavior: canAnimate() ? "smooth" : "auto",
    block: "start",
  });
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
 * The rows in view, or at most `margin` pixels out of it, after those that
 * are pinned.
 */
function visibleRows(margin = 0) {
  const rows = [...rowsByIndex.values()];
  const { top, bottom } = $("traceList").getBoundingClientRect();

  // Rows are in the order they're shown, so search for the first visible one.
  let first = 0;
  let end = rows.length;
  while (first < end) {
    const middle = (first + end) >> 1;
    const row = rows[middle];
    const isAbove = rowTop(row) + row.offsetHeight < top - margin;
    if (isAbove) first = middle + 1;
    else end = middle;
  }

  let last = first;
  while (
    last < rows.length &&
    rowTop(rows[last]) <= bottom + margin
  ) {
    last++;
  }

  // Pinned rows belong to blocks around the first one, or around what comes
  // right before it, and are out of view themselves.
  const pinned = rows[first]
    ? (blockAncestors[rows[first].dataset.index] ?? [])
        .map(findRow)
        .filter(
          (row) =>
            row?.classList.contains("is-pinned") &&
            rowTop(row) + row.offsetHeight < top - margin,
        )
    : [];

  return [...pinned, ...rows.slice(first, last)];
}

function findRow(index) {
  return rowsByIndex.get(index);
}

/*
 * The first step of the next iteration of the innermost loop around `index`,
 * or of the previous one if `direction` is -1. `index` itself if there's no
 * such iteration, or no loop.
 */
function findIteration(index, direction) {
  // A loop's own start and end rows count as in it.
  const own = trace[index].kind === "block_start" ? index : blockEndStart[index];
  const loop = [...(blockAncestors[index] ?? []), own].findLast(
    (block) => blockWidens[block],
  );
  if (loop === undefined) return index;

  const end = blockStartEnd[loop] ?? trace.length;
  const starts = [
    loop + 1,
    ...blockWidens[loop]
      .filter((widen) => trace[widen].converged !== true && widen + 1 < end)
      .map((widen) => widen + 1),
  ];

  // On those two rows, the current iteration is the one whose tab is open.
  // Without tabs, they're before the first one and after the last.
  let current = starts.findLastIndex((start) => start <= index);
  if (loop === own) {
    if (tabModeBlocks.has(loop)) current = activeLoopTabs.get(loop) ?? 0;
    else if (index !== loop) current = starts.length;
  }

  return starts[current + direction] ?? index;
}

/*
 * The step whose row comes after the one at `index` in the list, or before it
 * if `direction` is -1. Skips what has no row: the contents of closed blocks,
 * and the iterations whose tab isn't open. `index` itself if there's none.
 */
function findVisibleStep(index, direction) {
  for (let i = index + direction; i >= 0 && i < trace.length; i += direction) {
    if (rowsByIndex.has(i)) return i;
  }
  return index;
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
  $("traceLegend").classList.toggle("is-tracing", producer !== undefined);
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
