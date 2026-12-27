/*
 * Tables comparing states: a row per local / global / stack slot, and a
 * column per state. Loop iterations, joins and widens each have one.
 *
 * Written as VanJS components (deps/van.js): functions returning elements.
 */

/*
 * One row per local / global / stack slot of `states`, holding its value
 * (`text` and `term`) in each, or `null` where it doesn't exist. A state can
 * be `null` itself, if it's unreachable: that isn't a difference.
 */
function collectValueRows(states) {
  const rows = new Map();

  states.forEach((state, column) => {
    [
      ["local", state?.locals],
      ["global", state?.globals],
      ["stack", state?.stack],
    ].forEach(([section, values]) => {
      (normalizeValues(values) ?? []).forEach((value, position) => {
        const label = `${section} ${value.key ?? position}`;
        if (!rows.has(label)) {
          rows.set(label, { label, section, values: states.map(() => null) });
        }
        rows.get(label).values[column] = value;
      });
    });
  });

  // A value first seen in a later state would otherwise come after the other
  // sections' rows.
  const order = ["local", "global", "stack"];
  return [...rows.values()]
    .sort((a, b) => order.indexOf(a.section) - order.indexOf(b.section))
    .map((row) => {
      const texts = row.values
        .filter((_, column) => states[column])
        .map((value) => value?.text);
      return { ...row, isDifferent: new Set(texts).size > 1 };
    });
}

/*
 * The table, with only the rows that differ unless `showSame` (a VanJS
 * state) is set, and what toggles it.
 *
 * `columns` are `{ header, isCurrent }`, `isCurrent` being the one that the
 * state cards show. With `isSequence`, each column comes after the one
 * before it, so what changed in between is marked; otherwise they're
 * alternatives. `sameNote` says that nothing differs.
 */
function ValueTable({ columns, rows, isSequence = false, showSame, sameNote }) {
  const sameCount = rows.filter((row) => !row.isDifferent).length;
  const allSame = sameCount === rows.length;

  return [
    allSame && p({ class: "value-table-note" }, sameNote),

    div(
      {
        class: "value-table-scroll",
        hidden: () => allSame && !showSame.val,
      },
      table(
        { class: "value-table" },
        thead(
          tr(
            th({ scope: "col" }, "Value"),
            columns.map(({ header, isCurrent }) =>
              th({ scope: "col", class: isCurrent ? "active" : "" }, header),
            ),
          ),
        ),
        tbody(rows.map((row) => ValueRow({ ...row, columns, isSequence, showSame }))),
      ),
    ),

    sameCount > 0 && SameToggle({ count: sameCount, isSequence, showSame }),
  ].filter(Boolean);
}

function ValueRow({ label, values, isDifferent, columns, isSequence, showSame }) {
  return tr(
    { hidden: () => !isDifferent && !showSame.val },
    th({ scope: "row" }, label),
    values.map((value, column) => {
      // Most cells here are changes, so they're only marked lightly, except
      // in the current column (see style.css).
      const isSame = isSequence
        ? column > 0 && value?.text === values[column - 1]?.text
        : !isDifferent;
      const isChanged = isSequence && column > 0 && !isSame;
      return td(
        {
          class: classes(
            isSame && "is-same",
            isChanged && "is-changed",
            columns[column].isCurrent && "is-current",
          ),
          // The value's name in the context (see `highlightTerm`).
          ...(value?.term && { "data-term": value.term }),
        },
        value?.text ?? "—",
        value?.term ? TermName(value.term) : null,
      );
    }),
  );
}

function SameToggle({ count, isSequence, showSame }) {
  const same = isSequence ? "unchanged" : "identical";

  return button(
    {
      type: "button",
      class: "value-table-toggle",
      onclick: () => (showSame.val = !showSame.val),
    },
    () =>
      showSame.val
        ? `Hide ${same} values`
        : `Show ${count} ${same} value${count === 1 ? "" : "s"}`,
  );
}

/*
 * Whether joins and widens also list the values that are the same everywhere.
 * Kept from one step to the next.
 */
const showSameValues = van.state(false);

/*
 * Compares states that belong to a step: `{ label, title, state, isCurrent }`
 * each, with a `null` state for one that can't be reached.
 */
function StateComparison({ states, isSequence = false }) {
  const rows = collectValueRows(states.map(({ state }) => state));

  // On its own, there's nothing to compare a state with: show all of it.
  const reachableCount = states.filter(({ state }) => state).length;
  const isAlone = reachableCount < 2;

  return ValueTable({
    columns: states.map(({ label, title = "", state, isCurrent = false }) => ({
      isCurrent,
      header: [
        span({ title }, label),
        state ? null : span({ class: "badge badge-unreachable" }, "unreachable"),
      ],
    })),
    rows: isAlone ? rows.map((row) => ({ ...row, isDifferent: true })) : rows,
    isSequence,
    showSame: showSameValues,
    sameNote:
      reachableCount === 0
        ? "Unreachable: execution never gets there."
        : "All values are the same in these states.",
  });
}
