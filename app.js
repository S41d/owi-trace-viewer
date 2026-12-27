/*
 * Selection, loading and keyboard control, tying together the files in js/.
 *
 * All of these are plain scripts sharing one global scope, not modules:
 * browsers refuse `import` on pages opened straight from disk, which is how
 * the viewer is used. index.html loads this one last.
 */

let selected = 0;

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
  $("prismTheme").href = `deps/prism-${next}.css`;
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
