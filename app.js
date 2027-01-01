/*
 * Selection, loading and keyboard control, tying together the files in js/.
 *
 * All of these are plain scripts sharing one global scope, not modules:
 * browsers refuse `import` on pages opened straight from disk, which is how
 * the viewer is used. index.html loads this one last.
 */

let selected = 0;

function selectState(index) {
  animateCards(() => showState(index));
}

function showState(index) {
  const previouslySelected = selected;
  selected = index;

  const state = trace[index];

  const ancestors = blockAncestors[index] || [];
  ancestors.forEach((a) => collapsedBlocks.delete(a));

  if (!isLeftByPins(index)) {
    // Keeps only the pinned blocks that it's in.
    pinnedBlocks = pinnedBlocks.filter((block) => isInBlock(index, block));
    animateList(renderList);
  } else if (!findRow(index)) {
    // A row in a closed block, or in a loop iteration whose tab isn't open,
    // doesn't exist yet. Updating the innermost block around it that does have
    // one opens the right tabs, and everything in between.
    // Not by `animateBlock`: the row has to be in its place to scroll to it.
    const block = ancestors.findLast((a) => findRow(a));
    animateList(() => updateBlock(block));
  }

  findRow(previouslySelected)?.classList.remove("active");
  findRow(index)?.classList.add("active");
  markScopes();

  $("emptyState").classList.add("is-hidden");
  $("details").classList.remove("is-hidden");

  const isWast = isWastEvent(state);

  $("stepNumber").textContent = `#${state.id}`;
  $("stepNumber").title = `Execution step ${state.id}`;
  const isEvent = isAnalysisEvent(state);
  $("stepEvent").replaceChildren(...(isEvent ? [EventLabel(state)] : []));
  $("stepEvent").className = isEvent
    ? classes(`kind-${state.kind}`, state.converged === true && "is-converged")
    : "is-hidden";
  $("instruction").classList.toggle("is-secondary", isEvent);
  highlightWasm(
    $("instruction"),
    isWast ? wastDisplayCmd(index, state) : state.instr,
  );
  // Script commands don't have one.
  $("instrId").textContent = `instr_id ${state.instr_id}`;
  $("instrId").classList.toggle("is-hidden", isWast);

  // A widen event doesn't record its own result, but it can be found
  // elsewhere in the trace (see `widenResult`).
  const isWiden = state.kind === "widen";
  const shownState = isWiden ? widenResult(index) : state;

  // `null` means the instruction has no successor state at all (it
  // traps, returns, or this path is unreachable): show a single
  // banner instead of three cards each individually saying so.
  const hasState = shownState?.stack !== null && shownState?.stack !== undefined;
  const note = stateNote(index, hasState);
  // A note about a state that is there goes in the header, where it doesn't
  // push the state down.
  $("stepNote").textContent = [boundaryNote(state), hasState && note]
    .filter(Boolean)
    .join(" · ");
  // The whole text, in case it's cut off.
  $("stepNote").title = $("stepNote").textContent;
  $("noStateBanner").textContent = note;
  $("noStateBanner").classList.toggle("is-hidden", hasState);
  $("stateSections").classList.toggle("is-hidden", !hasState);

  let diffAgainst = null;

  if (hasState) {
    diffAgainst = stateBefore(index);

    $("stack").replaceChildren(
      ...StackValues(shownState.stack, diffAgainst?.stack),
    );
    renderValues("locals", shownState.locals, diffAgainst?.locals);
    renderValues("globals", shownState.globals, diffAgainst?.globals);

    $("stackCount").textContent = countLabel(shownState.stack);
    $("localsCount").textContent = countLabel(shownState.locals);
    $("globalsCount").textContent = countLabel(shownState.globals);
  }

  renderCallStack(shownState?.call_stack, diffAgainst?.call_stack);
  // Once the rest of the header is there, for the room it leaves.
  renderFullInstruction(
    isWast ? wastDisplayCmd(index, state, true) : state.instr,
  );
  renderWarnings(state.warnings);
  renderContext(state.context, diffAgainst?.context);
  renderEvolution(index);
  renderMergeInputs(state, index);
  renderJumpTargets(state.jts, index);
  renderTestResult(assertOutcome(index, state));

  // What was highlighted belonged to the step shown before.
  highlightTerm(undefined);
}

/* ------------------------------------------------------------------
 * Loading a trace
 * ------------------------------------------------------------------ */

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
  // Loops start out showing their iterations as tabs.
  tabModeBlocks = new Set(Object.keys(blockWidens).map(Number));
  activeLoopTabs = new Map();
  pinnedBlocks = [];
  scrolledWhenPinned = new Map();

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

/*
 * Shows which trace is open, in the page and in the browser's tab.
 */
function showTraceName(name) {
  if (!name) return;
  $("traceName").textContent = name;
  $("traceName").title = name;
  document.title = `${name} · Execution Trace`;
}

$("fileInput").addEventListener("change", async (event) => {
  const file = event.target.files[0];

  if (!file) {
    return;
  }

  try {
    loadTrace(parseTrace(await file.text()));
    showTraceName(file.name);
  } catch (error) {
    $("traceList").innerHTML = `
      <div class="error">
        Could not load trace: ${escapeHtml(error.message)}
      </div>
    `;
  }
});

/* ------------------------------------------------------------------
 * Theme toggle
 * ------------------------------------------------------------------ */

const THEME_KEY = "owi-tracer-theme";

// The inline script in <head> already set the initial theme (to avoid
// a flash of the wrong theme); this just wires up the toggle button.
$("themeToggle").addEventListener("click", () => {
  const current = document.documentElement.dataset.theme;
  const next = current === "light" ? "dark" : "light";

  const apply = () => {
    document.documentElement.dataset.theme = next;
    $("prismTheme").href = `deps/prism-${next}.css`;
  };
  localStorage.setItem(THEME_KEY, next);

  // Fades the whole page over, where the browser can.
  if (document.startViewTransition && canAnimate()) {
    document.startViewTransition(apply);
  } else {
    apply();
  }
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

  // Leave the browser its own shortcuts, like Ctrl+P.
  if (event.ctrlKey || event.metaKey || event.altKey) {
    return;
  }

  setRapid(event.repeat);

  let nextIndex = selected;

  switch (event.key) {
    /*
     * Previous / next row in the list, whatever is hidden in between.
     */
    case "ArrowUp":
      nextIndex = findVisibleStep(selected, -1);
      break;

    case "ArrowDown":
      nextIndex = findVisibleStep(selected, 1);
      break;

    /*
     * The start of the block around the selected step: its parent.
     */
    case "p":
      nextIndex = findParentBlock(selected);
      break;

    /*
     * Previous / next iteration of the loop around the selected step. The
     * divider between the panels has its own use for these while focused.
     */
    case "ArrowLeft":
      nextIndex = findIteration(selected, -1);
      break;

    case "ArrowRight":
      nextIndex = findIteration(selected, 1);
      break;

    /*
     * Expand/collapse the block currently selected (mirrors clicking
     * its block-start icon).
     */
    case "Enter":
    case " ":
      // Any other focused button, like an iteration's tab, handles its own.
      if (target.closest?.("button:not(.trace-row)")) return;

      // A focused row would be clicked, but it's the last one that was
      // clicked already, which isn't always the selected one.
      event.preventDefault();
      if (trace[selected].kind === "block_start") toggleBlock(selected);
      return;

    default:
      return;
  }

  event.preventDefault();

  if (nextIndex !== selected) {
    // A row that was clicked has the focus: it goes along, or that row would
    // now be outlined.
    const isRowFocused = document.activeElement?.closest(".trace-row") != null;
    selectState(nextIndex);

    const row = findRow(nextIndex);
    if (isRowFocused) row?.focus({ preventScroll: true });
    scrollToRow(row, { behavior: "smooth" });
  }
});

/* ------------------------------------------------------------------
 * Initial render
 * ------------------------------------------------------------------ */

const embeddedTrace = $("embedded-trace");

if (embeddedTrace) {
  try {
    loadTrace(parseTrace(embeddedTrace.textContent));
    showTraceName(embeddedTrace.dataset.name);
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

document.addEventListener("keyup", (event) => {
  setRapid(false);
  // Some browsers only click a focused button when Space is released.
  if (event.key === " " && event.target.closest?.(".trace-row")) {
    event.preventDefault();
  }
});
window.addEventListener("blur", () => setRapid(false));
