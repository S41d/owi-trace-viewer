/*
 * Where values come from: how each Codex term was computed, which terms it
 * depends on and which use it. Nothing here depends on the page.
 */

/*
 * Map of term name -> how that term was computed, `{ parts, operands, note }`
 * (see collectDefinitions; `note` has the details, if any), and the reverse: term name -> names of the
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

/*
 * The same for the instructions that changed what's known about a term
 * without computing it again, as a branch does with its condition.
 */
let termChanges = new Map();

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
 * The state to compare an event's own with, to tell what it changed, or
 * `null` if there isn't one.
 *
 * A `br` (or `br_table`, but not `br_if`, which can go on to the next
 * instruction) jumps straight to its target: what counts after it is whatever came
 * before the branch, two steps back, not the branch instruction's own
 * (now-discarded) state. The previous event can also be a wast event (a
 * block/assertion boundary), which has no `.instr` at all.
 * A widen's result is compared with the state its iteration began from, so
 * what stands out is what widening changed.
 */
function stateBefore(index) {
  const event = trace[index];
  if (event.kind === "widen") return widenInput(event, "previous");
  if (event.instr.startsWith("br ")) return null;

  const previous = trace[index - 1] ?? null;
  return previous &&
    !isWastEvent(previous) &&
    /^br(_table)? /.test(previous.instr)
    ? (trace[index - 2] ?? null)
    : previous;
}

/*
 * What a printed context says about each term, or `null` without one.
 */
function contextValues(context) {
  const entries = context ? parseContext(context)?.entries : null;
  return entries && new Map(entries.map(({ term, value }) => [term, value]));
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
 * Where a slot (see `stateSlots`) of the state at `index` lives, as a part of
 * a definition. Only globals are the same in every call.
 */
function slotPart(label, index) {
  return { slot: label, frame: label.startsWith("global") ? undefined : frameOf(index) };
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
  termChanges = new Map();

  const record = (map, term, index) => {
    if (term === null) return;
    if (!map.has(term)) map.set(term, []);
    if (map.get(term).at(-1) !== index) map.get(term).push(index);
  };

  const define = (term, parts, note = "") => {
    if (term === null || termDefinitions.has(term)) return;

    const operands = parts.flatMap((part) => (part.term ? [part.term] : []));
    // Codex can simplify a result to one of its operands ("x + 0").
    if (operands.includes(term)) return;

    termDefinitions.set(term, { parts, operands, note });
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

    const contextBefore = after && stateBefore(index)?.context;
    if (event.context && contextBefore && event.context !== contextBefore) {
      const valuesBefore = contextValues(contextBefore);
      contextValues(event.context)?.forEach((value, term) => {
        if (valuesBefore?.has(term) && valuesBefore.get(term) !== value) {
          record(termChanges, term, index);
        }
      });
    }

    if (event.kind === "widen") {
      const loop = blockAncestors[index]?.at(-1);
      const iteration = loopWidensFor(index).indexOf(index) + 1;
      stateSlots(widenInput(event, "next")).forEach(({ label, value }) => {
        define(
          value.term,
          [slotPart(label, index), ` after iteration ${iteration} of `, { block: loop }],
          "Joined with its value from before the loop",
        );
        if (!termProducers.has(value.term)) record(termProducers, value.term, index);
      });
      stateSlots(after).forEach(({ label, value }) => {
        define(
          value.term,
          [slotPart(label, index), " at the start of ", { block: loop }],
          "At the start of each iteration, after widening",
        );

        // Each widening starts another iteration with the same loop variable,
        // except the last, which found there was nothing left to change. The
        // variables of the loops around it are in its state too, but aren't its
        // own.
        const isLoopVariable =
          termProducers
            .get(value.term)
            ?.every((i) => trace[i].kind === "widen" && blockAncestors[i]?.at(-1) === loop) ??
          true;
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
      define(
        value.term,
        event.kind === "block_end"
          ? [slotPart(label, index), " at the end of ", { block: blockEndStart[index] }]
          : [`introduced at step ${event.id}, ${event.instr}`],
      );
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
 * The instructions that, according to `steps` (`termConsumers` or
 * `termChanges`), use or change the value of `term` seen from `index`: up to
 * the next time that term is computed.
 */
function stepsFor(steps, term, index) {
  const producer = producerOf(term, index);
  if (producer === undefined) return [];

  const next =
    termProducers.get(term).find((other) => other > producer) ?? Infinity;
  return (steps.get(term) ?? []).filter(
    (step) => step > producer && step < next,
  );
}

/*
 * How a term was computed: a list of texts, `{ term }`s and `{ block }`s (by
 * start index), or `null` if that isn't known.
 */
function definitionParts(term) {
  return termDefinitions.get(term)?.parts.map((part) => part.slot ?? part) ?? null;
}

/*
 * The call that the local or stack slot in a term's definition belongs to, by
 * its start index. `undefined` if there's none, or if it's the one that the
 * step at `index` is in, which goes without saying.
 */
function definitionFrame(term, index) {
  const frame = termDefinitions.get(term)?.parts.find((part) => part.slot)?.frame;
  return frame === frameOf(index) ? undefined : frame;
}

function definitionText(term, index) {
  const parts = definitionParts(term);
  if (!parts) return null;

  const text = parts
    .map((part) =>
      part.block === undefined ? (part.term ?? part) : blockName(part.block),
    )
    .join("");
  const frame = definitionFrame(term, index);
  return frame === undefined ? text : `${text}, in ${blockName(frame)}`;
}

/*
 * A block's instruction, with its step number as in the trace list if there's
 * no label or function to tell it apart.
 */
function blockName(block) {
  const { instr, id } = trace[block];
  return isCall(block) || instr.includes("$") ? instr : `${instr} #${id}`;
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
