/*
 * The value evolution table: how values change across loop iterations.
 */

/*
 * Whether the table also lists values that never change.
 */
const showUnchangedValues = van.state(false);

/*
 * Shows how a loop's values change from one iteration to the next.
 */
function renderEvolution(index) {
  const widens = loopWidensFor(index);

  fillCard("evolution", widens.length > 0 ? Evolution({ widens, index }) : null);

  // With many iterations, bring the selected one into view.
  const active = $("evolution").querySelector("th.active");
  if (active) {
    const scroller = active.closest(".value-table-scroll");
    scroller.scrollLeft =
      active.offsetLeft - (scroller.clientWidth - active.offsetWidth) / 2;
  }
}

/*
 * `widens` are the loop's widen events, one per iteration, and `index` is
 * the selected step.
 *
 * A widen event records no resulting state, but its "previous" input is
 * the state that iteration started from: the interpreter widens it with
 * the state at the loop's back edge, then runs the next iteration from the
 * result. So on a converged widen, "previous" is the fixpoint itself.
 */
function Evolution({ widens, index }) {
  return ValueTable({
    columns: widens.map((widenIndex, column) => ({
      isCurrent: widenIndex === index,
      header: IterationHeader({ widenIndex, column }),
    })),
    rows: collectValueRows(
      widens.map((widenIndex) => widenInput(trace[widenIndex], "previous")),
    ),
    isSequence: true,
    showSame: showUnchangedValues,
    sameNote: "No value changes between iterations.",
  });
}

function IterationHeader({ widenIndex, column }) {
  const goTo = () => {
    selectState(widenIndex);
    // Selecting redraws this table; keep keyboard focus here.
    $("evolution")
      .querySelectorAll("th button")
      [column]?.focus({ preventScroll: true });
  };

  return [
    button(
      { type: "button", title: "Go to the end of this iteration", onclick: goTo },
      `Iteration ${column + 1}`,
    ),
    trace[widenIndex].converged === true
      ? span({ class: "badge badge-converged" }, "fixpoint")
      : null,
  ];
}
