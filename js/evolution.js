/*
 * The value evolution table: how values change across loop iterations.
 *
 * Written as VanJS components (deps/van.js): functions returning elements.
 */

/*
 * Whether the table also lists values that never change. A VanJS state:
 * whatever reads it below through a function follows it on its own.
 */
const showUnchangedValues = van.state(false);

/*
 * One row per local / global / stack slot, holding its value (`text` and
 * `term`) at the start of each iteration, or `null` where it doesn't exist.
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
        rows.get(label).values[column] = value;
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
  const widens = loopWidensFor(index);

  fillCard("evolution", widens.length > 0 ? Evolution({ widens, index }) : null);

  // With many iterations, bring the selected one into view.
  const active = $("evolution").querySelector("th.active");
  if (active) {
    const scroller = active.closest(".evolution-scroll");
    scroller.scrollLeft =
      active.offsetLeft - (scroller.clientWidth - active.offsetWidth) / 2;
  }
}

/*
 * `widens` are the loop's widen events, one per iteration, and `index` is
 * the selected step.
 */
function Evolution({ widens, index }) {
  const rows = collectEvolution(widens).map((row) => ({
    ...row,
    isChanging: row.values.some((value) => value?.text !== row.values[0]?.text),
  }));
  const unchangedCount = rows.filter((row) => !row.isChanging).length;
  const changesNothing = unchangedCount === rows.length;

  return [
    changesNothing &&
      p({ class: "evolution-note" }, "No value changes between iterations."),

    div(
      {
        class: "evolution-scroll",
        hidden: () => changesNothing && !showUnchangedValues.val,
      },
      table(
        { class: "evolution-table" },
        thead(EvolutionHeader({ widens, index })),
        tbody(rows.map((row) => EvolutionRow({ ...row, widens, index }))),
      ),
    ),

    unchangedCount > 0 && UnchangedToggle({ count: unchangedCount }),
  ].filter(Boolean);
}

function EvolutionHeader({ widens, index }) {
  const goTo = (widenIndex, column) => {
    selectState(widenIndex);
    // Selecting redraws this table; keep keyboard focus here.
    $("evolution")
      .querySelectorAll("th button")
      [column]?.focus({ preventScroll: true });
  };

  return tr(
    th({ scope: "col" }, "Value"),
    widens.map((widenIndex, column) =>
      th(
        { scope: "col", class: widenIndex === index ? "active" : "" },
        button(
          {
            type: "button",
            title: "Go to the end of this iteration",
            onclick: () => goTo(widenIndex, column),
          },
          `Iteration ${column + 1}`,
        ),
        trace[widenIndex].converged === true
          ? span({ class: "badge badge-converged" }, "fixpoint")
          : null,
      ),
    ),
  );
}

function EvolutionRow({ label, values, isChanging, widens, index }) {
  return tr(
    { hidden: () => !isChanging && !showUnchangedValues.val },
    th({ scope: "row" }, label),
    values.map((value, column) => {
      // Most cells here are changes, so they're only marked lightly,
      // except in the selected iteration's column (see style.css).
      const isSame = value?.text === values[column - 1]?.text;
      const change = isSame ? "is-same" : "is-changed";
      return td(
        {
          class: classes(
            column > 0 && change,
            widens[column] === index && "is-current",
          ),
          // The value's name in the context (see `highlightTerm`).
          ...(value?.term && { "data-term": value.term }),
        },
        value?.text ?? "—",
      );
    }),
  );
}

function UnchangedToggle({ count }) {
  return button(
    {
      type: "button",
      class: "evolution-toggle",
      onclick: () => (showUnchangedValues.val = !showUnchangedValues.val),
    },
    () =>
      showUnchangedValues.val
        ? "Hide unchanged values"
        : `Show ${count} unchanged value${count === 1 ? "" : "s"}`,
  );
}
