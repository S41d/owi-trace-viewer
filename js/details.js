/*
 * The details of the selected step on the right.
 *
 * Capitalized functions are VanJS components: they return elements. The
 * `render...` ones put them on the page.
 */

/*
 * Fills the card `<id>Card` with `children`, or hides it if there are none.
 */
function fillCard(id, children) {
  $(`${id}Card`).classList.toggle("is-hidden", !children);
  $(id).replaceChildren(...(children ?? []));
}

/*
 * Selects a step and shows its row in the list.
 */
function goToStep(index) {
  selectState(index);
  findRow(index)?.scrollIntoView({ block: "nearest" });
  scrollToPinned(index);
  highlightVisibleRows();
}

/*
 * A term's name, as a button leading to the step that computed it. Plain
 * text if that step isn't known, or is the one already selected.
 */
function TermName(term, props = {}) {
  const definition = definitionText(term, selected);
  const producer = producerOf(term, selected);
  const title = definition ? [`${term} = ${definition}`] : [];

  if (producer === undefined || producer === selected) {
    if (producer === selected) title.push("Computed by this step");
    return span({ ...props, class: "term-name", title: title.join("\n") }, term);
  }

  title.push(`Click to go to step ${trace[producer].id}, which computed it`);
  return button(
    {
      ...props,
      type: "button",
      class: "term-name",
      title: title.join("\n"),
      onclick: () => goToStep(producer),
    },
    term,
  );
}

/*
 * The name of a call, loop or other block that a definition mentions, which
 * goes to where it starts.
 */
function BlockName(block) {
  if (block === selected) return blockName(block);

  return button(
    {
      type: "button",
      class: "block-name",
      title: `Go to step ${trace[block].id}, where it starts`,
      onclick: () => goToStep(block),
    },
    blockName(block),
  );
}

/*
 * What the state is when that isn't obvious (a widen's), shown next to the
 * step's number, or why there isn't one, shown in its place. Empty for a
 * plain step.
 */
function stateNote(index, hasState) {
  const state = trace[index];

  if (state.kind === "widen") {
    if (!hasState) return "The trace doesn't record the state after this widen.";
    if (state.converged === true) {
      return "This iteration added nothing new, so the loop stops here.";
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

/*
 * `testRes` is the result of `assertOutcome`: "ok", a `{expected, got}`
 * mismatch, a plain failure message, or `undefined` for anything that isn't
 * a concluded assertion (hidden entirely in that case).
 */
function renderTestResult(testRes) {
  const pass = (text) => div({ class: "value test-result-pass" }, text);
  const fail = (text) => div({ class: "value test-result-fail" }, text);

  if (testRes === undefined) {
    fillCard("testResult", null);
  } else if (testRes === "ok") {
    fillCard("testResult", [pass("✓ Passed")]);
  } else if (testRes === null || typeof testRes !== "object") {
    fillCard("testResult", [fail(`Failed: ${testRes}`)]);
  } else {
    fillCard("testResult", [
      fail(`Expected: ${testRes.expected}`),
      fail(`Got: ${testRes.got}`),
    ]);
  }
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
  const parsed = context ? parseContext(context) : null;

  $("contextId").textContent = parsed ? `#${parsed.id}` : "";
  $("contextLegend").classList.toggle("is-hidden", termDefinitions.size === 0);

  if (parsed === null) {
    // An unexpected printer format is still worth showing verbatim.
    fillCard("context", context ? [context] : null);
    return;
  }

  const previousValues = contextValues(previousContext);

  const changeOf = ({ term, value }) => {
    if (!previousValues || previousValues.get(term) === value) return null;
    return previousValues.has(term) ? "changed" : "added";
  };

  fillCard(
    "context",
    parsed.entries.length > 0
      ? parsed.entries.map((entry) => ContextEntry(entry, changeOf(entry)))
      : [span({ class: "context-empty" }, "empty")],
  );
}

/*
 * `change` is "added", "changed", or `null` if the step left it as it was.
 */
function ContextEntry({ term, value }, change) {
  const definition = definitionParts(term);
  const frame = definitionFrame(term, selected);

  return span(
    { class: classes("context-entry", change), "data-term": term },
    TermName(term),
    span({ class: "context-entry-value" }, value),
    definition
      ? span(
          {
            class: "context-entry-definition",
            title: termDefinitions.get(term).note,
          },
          "= ",
          definition.map((part) => {
            if (part.block !== undefined) return BlockName(part.block);
            return part.term ? TermName(part.term, { "data-term": part.term }) : part;
          }),
        )
      : null,
    frame === undefined ? null : FrameCallStack(frame),
  );
}

/*
 * The call stack of another call than the current one, which goes to it.
 */
function FrameCallStack(frame) {
  const frames = callStackNames(trace[frame].call_stack);

  return button(
    {
      type: "button",
      class: "context-entry-frame",
      title: `In another call: ${frames.join(" › ")}\nClick to go to step ${trace[frame].id}, where it starts`,
      onclick: () => goToStep(frame),
    },
    CallStackText(frames),
  );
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

  // Hides what the step changed meanwhile, to keep the two apart.
  $("details").classList.toggle("is-tracing", term !== undefined);

  document.querySelectorAll(".details-panel [data-term]").forEach((node) => {
    node.classList.toggle("is-linked", node.dataset.term === term);
    node.classList.toggle("is-dependency", dependencies.has(node.dataset.term));
    node.classList.toggle("is-user", users.has(node.dataset.term));
  });

  markInstructions(term);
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
  if (!warnings || warnings.length === 0) {
    fillCard("warnings", null);
    return;
  }

  $("warningsCount").textContent = warnings.length;
  fillCard(
    "warnings",
    warnings.map((message) => div({ class: "value warning-value" }, message)),
  );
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
 * resulting state, which is compared with them. Hidden entirely for
 * every other kind.
 */
function renderMergeInputs(state, index) {
  const isWiden = state.kind === "widen";

  $("mergeInputsTitle").textContent = isAnalysisEvent(state)
    ? eventName(state)
    : "";

  if (!state.inputs || state.inputs.length === 0) {
    fillCard("mergeInputs", null);
    return;
  }

  // The trace doesn't always record what a widen results in.
  const result = isWiden ? widenResult(index) : state;
  const isMissing = isWiden && result === null;

  // A widen's states follow each other. A join's inputs are alternatives:
  // neither comes before the other.
  fillCard(
    "mergeInputs",
    StateComparison({
      states: [
        ...state.inputs.map((input) => ({
          ...describeMergeInput(state, index, input.name),
          state: input.state,
        })),
        !isMissing && {
          label: isWiden ? "After widening" : "Joined",
          title: "The state shown above",
          state: result?.stack ? result : null,
        },
      ].filter(Boolean),
      isSequence: isWiden,
    }),
  );
}

/*
 * `jts` is the set of abstract states the interpreter would reach by
 * jumping to each candidate branch target from this step. It's
 * `null`/`undefined` when the instruction can't branch (e.g. a
 * `block_start`), in which case the card is hidden entirely rather
 * than shown empty. Each target can be collapsed, and has the same
 * Stack / Locals / Globals breakdown shown for the current
 * state, rather than a raw dumped string.
 */
function renderJumpTargets(jts, index) {
  const targets = normalizeJts(jts) ?? [];

  if (targets.length === 0) {
    fillCard("jumpTargets", null);
    return;
  }

  $("jumpTargetsCount").textContent = targets.length;
  fillCard(
    "jumpTargets",
    targets.map((target) =>
      JumpTarget({ ...target, destination: jumpDestination(index, target.label) }),
    ),
  );
}

/*
 * The name of the block a jump leads to, which goes there.
 */
function JumpLink({ block, landing, iteration }) {
  const { instr } = trace[block];
  const { kind, id } = trace[landing];

  let where = `${instr} ends`;
  if (iteration !== undefined) {
    where = `iteration ${iteration} of ${instr} starts`;
  } else if (kind === "widen") {
    where = `the last iteration of ${instr} ends`;
  } else if (landing === block) {
    where = `${instr} starts`;
  }

  return InnerButton(
    {
      class: "jump-link",
      title: `Go to step ${id}, where ${where}`,
      onactivate: () => goToStep(landing),
    },
    instr,
  );
}

/*
 * A jump target's collapsible list of states, with a link to where it is.
 * Pointing at it, or focusing something in it, marks only that target in the
 * trace list.
 */
function JumpTarget({ label, states = [], destination = null }) {
  const expanded = van.state(true);

  const unreachable = states.length === 1 && states[0] == null;
  const meta = unreachable
    ? "unreachable"
    : states.length === 1
      ? ""
      : `${states.length} states`;

  const markThis = () => destination && markJumpTargets([destination.block]);
  const markAll = () => markJumpTargets(branchTargets(selected));

  return div(
    {
      class: "jump-target-item",
      onmouseenter: markThis,
      onmouseleave: markAll,
      onfocusin: markThis,
      onfocusout: markAll,
    },
    button(
      {
        type: "button",
        class: () => classes("jump-target-header", expanded.val && "is-expanded"),
        "aria-expanded": () => String(expanded.val),
        onclick: () => (expanded.val = !expanded.val),
      },
      span({ class: "chevron" }),
      span({ class: "jump-target-label" }, label),
      destination ? JumpLink(destination) : null,
      span({ class: "jump-target-meta muted" }, meta),
    ),
    div(
      { class: () => classes("jump-target-body", !expanded.val && "is-collapsed") },
      div(
        { class: "jump-target-clip" },
        div(
          { class: "jump-target-content" },
          states.map((state, index) =>
            div(
              { class: "jump-target-state" },
              states.length > 1
                ? div({ class: "jump-target-state-label muted" }, `State ${index + 1}`)
                : null,
              state == null
                ? EmptyValue("unreachable", "no-state")
                : StateGrid(state),
            ),
          ),
        ),
      ),
    ),
  );
}

/*
 * The call stack is left out: only calling or returning from a function
 * changes it, so it's always the current step's.
 */
function StateGrid(state) {
  const section = (title, name, Component = Values) =>
    div(
      { class: "jump-target-state-section" },
      div({ class: "jump-target-state-title" }, title),
      div({ class: "values" }, Component(state[name])),
    );

  return div(
    { class: "jump-target-state-grid" },
    section("Stack", "stack", StackValues),
    section("Locals", "locals"),
    section("Globals", "globals"),
  );
}

/*
 * How many functions of a deep call stack are shown on each side of the "…".
 */
const CALL_STACK_ENDS = { outer: 1, inner: 3 };

function callStackNames(callStack) {
  return (normalizeValues(callStack) ?? []).map(({ text }) => text);
}

function CallStackText(frames) {
  const { outer, inner } = CALL_STACK_ENDS;
  const shown =
    frames.length > outer + inner + 1
      ? [...frames.slice(0, outer), "…", ...frames.slice(-inner)]
      : frames;

  return [span({ class: "call-stack-label" }, "call stack"), ` ${shown.join(" › ")}`];
}

/*
 * The functions being called, outermost first, in the header. Hidden if
 * there's no state, or no function.
 */
function renderCallStack(callStack, previousCallStack) {
  const frames = callStackNames(callStack);
  const previous = previousCallStack && callStackNames(previousCallStack);

  const element = $("callStack");
  element.classList.toggle("is-hidden", frames.length === 0);
  element.classList.toggle(
    "changed",
    Boolean(previous) && previous.join() !== frames.join(),
  );
  element.title = `Call stack, ${frames.length} deep: ${frames.join(" › ")}`;
  element.replaceChildren(...CallStackText(frames));
}

/*
 * Whether a step starts or ends what's nested in the trace. Not called a
 * block on the page: calls, loops and script commands have these steps too,
 * and it would read as Wasm's own `block`.
 */
function boundaryNote(state) {
  return { block_start: "Start", block_end: "End" }[state.kind];
}

/*
 * The header has the instruction on one line. The whole `text` goes below it
 * if that isn't enough: for a script command with several lines, like a
 * module definition, or for a line that's cut off.
 */
function renderFullInstruction(text) {
  const { scrollWidth, clientWidth } = $("instruction");
  const isWhole = !text.includes("\n") && scrollWidth <= clientWidth;

  $("fullInstruction").classList.toggle("is-hidden", isWhole);
  if (!isWhole) highlightWasm($("fullInstruction"), text);
}

function countLabel(values) {
  const normalized = normalizeValues(values);
  return normalized === null || normalized === undefined
    ? "—"
    : normalized.length;
}

function renderValues(elementId, values, previousValues = null) {
  $(elementId).replaceChildren(...Values(values, previousValues));
}

/*
 * A list of values, with those that differ from `previousValues`
 * highlighted.
 */
function Values(values, previousValues = null) {
  values = normalizeValues(values);
  previousValues = normalizeValues(previousValues);

  // `null` means there's no state at all here (e.g. the instruction
  // traps, returns, or is otherwise unreachable) — distinct from a
  // state that simply happens to be empty.
  if (values === null || values === undefined) {
    return [EmptyValue("no state", "no-state")];
  }

  // If the previous state wasn't empty, the state changed.
  if (values.length === 0) {
    return [EmptyValue("empty", previousValues?.length > 0 && "changed")];
  }

  return values.map((value, index) => {
    if (!previousValues) return Value(value, null);

    // Keyed entries are matched by key rather than by position, so the
    // diff stays meaningful even when a binding appears or disappears
    // partway through the map.
    const previous =
      value.key !== null
        ? previousValues.find(({ key }) => key === value.key)
        : previousValues[index];

    if (previous?.text === value.text) return Value(value, null);
    return Value(value, previous === undefined ? "added" : "changed");
  });
}

/*
 * The top of the stack first. The trace has it last, which is also what the
 * comparison goes by: pushing or popping leaves the values below in place.
 */
function StackValues(values, previousValues) {
  return Values(values, previousValues).reverse();
}

/*
 * `change` is "added", "changed", or `null` if the step left it as it was.
 */
function Value({ key, text, term }, change) {
  const type = ["i32", "i64", "f32", "f64", "v128"].find((t) =>
    text.startsWith(t),
  );

  return div(
    {
      class: classes("value", type && `type-${type}`, change),
      // The value's name in the context (see `highlightTerm`).
      ...(term !== null && { "data-term": term }),
    },
    // An entry from a printed map (`globals`) is bound to an index the
    // trace names explicitly, so show it; a purely positional value
    // (`stack`) has no such name.
    key !== null ? span({ class: "value-key" }, key) : null,
    span({ class: "value-text" }, text),
    term !== null ? TermName(term) : null,
  );
}

function EmptyValue(text, modifier) {
  return div({ class: classes("value empty-value", modifier) }, text);
}
