/*
 * The loaded trace and its structure: nested blocks, loop iterations and
 * script commands. Nothing here depends on the page.
 */

let trace = [];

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
 * The reverse: block_start trace index -> its block_end's.
 */
let blockStartEnd = {};

/*
 * Map of block_start trace index -> indices of the widen events directly
 * inside that block, one per completed loop iteration. Rebuilt when a
 * trace is loaded (see buildTree).
 */
let blockWidens = {};

/*
 * Map of block_start trace index -> its node in `traceTree`, rebuilt when a
 * trace is loaded (see buildTree).
 */
let blockNodes = {};

/*
 * The trace as nested blocks (see buildTree). It only depends on the trace,
 * so it's built once, when one is loaded.
 */
let traceTree = [];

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
 * The steps that the analysis adds between instructions: their `instr` is
 * only the one they belong to.
 */
const ANALYSIS_EVENTS = {
  join: { symbol: "⊔", name: "Join" },
  widen: { symbol: "∇", name: "Fixpoint step" },
};

/*
 * What to call one of them. A widen is named after what it's for, looking for
 * the loop's fixpoint, and says if it's the one that got there.
 */
function eventName({ kind, converged }) {
  if (kind === "widen" && converged === true) return "Fixpoint reached";
  return ANALYSIS_EVENTS[kind].name;
}

function isAnalysisEvent({ kind }) {
  return Object.hasOwn(ANALYSIS_EVENTS, kind);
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
 * "End" note, so there's no need to also prefix the text.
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
  blockStartEnd = {};
  blockWidens = {};
  blockNodes = {};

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
          blockStartEnd[startIndex] = i;
          end = { state: traceData[i], index: i };
          i++;
        }

        const node = {
          type: "block",
          start: { state, index: startIndex },
          children,
          end,
        };
        blockNodes[startIndex] = node;
        nodes.push(node);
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
      isAfter: converged,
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
 * The blocks around a step that branches count, by their start indices: from
 * the inside out, up to the function's own body, which is its `call` here.
 * An `if` doesn't count: the interpreter runs its branch as a `block` inside
 * it, which does.
 */
function labelsAround(index) {
  const labels = [];
  for (const block of [...(blockAncestors[index] ?? [])].reverse()) {
    const instr = trace[block].instr ?? "";
    if (!/^if\b/.test(instr)) labels.push(block);
    if (isCall(block)) break;
  }
  return labels;
}

function isCall(index) {
  return /^(return_)?call/.test(trace[index].instr ?? "");
}

/*
 * The `call` whose locals and stack the state at `index` has, by its start
 * index. A call's own start and end rows are already in it. `undefined`
 * outside of any function.
 */
function frameOf(index) {
  const own = trace[index].kind === "block_start" ? index : blockEndStart[index];
  return [...(blockAncestors[index] ?? []), own].findLast(
    (block) => block !== undefined && isCall(block),
  );
}

/*
 * The start indices of the blocks that a branch instruction (`br`, `br_if`,
 * `br_table`, ...) can jump to with the values it has at this step, which can
 * be fewer than it names. For a `return`, that's the function's `call`. Empty
 * for any other instruction.
 */
function branchTargets(index) {
  const instr = trace[index]?.instr ?? "";
  const labels = labelsAround(index);

  if (instr === "return") {
    return labels.length > 0 && jumpsTo(index, "ret") ? [labels.at(-1)] : [];
  }

  const depths = instr.match(/^br\w*((?:\s+\d+)+)/)?.[1];
  if (!depths) return [];

  const targets = depths
    .trim()
    .split(/\s+/)
    .filter((depth) => jumpsTo(index, depth))
    .map((depth) => labels[depth]);
  return [...new Set(targets)].filter((block) => block !== undefined);
}

/*
 * Whether the step at `index` can jump to `label` itself. Its `jts` also has
 * the jumps of the steps before it, so that's if it added one.
 */
function jumpsTo(index, label) {
  const { jts } = trace[index];
  // Without them, there's no telling: assume that it can.
  if (!jts) return true;

  const count = (event) => event?.jts?.[label]?.length ?? 0;
  return count(trace[index]) > count(trace[index - 1]);
}

/*
 * Where a jump listed at a step (see `renderJumpTargets`) leads: the `block`
 * it targets, by its start index, and the row where execution goes on from
 * (`landing`). That's the end of the block, or for a loop the first step of
 * its next iteration, whose number is `iteration`. `label` counts blocks like
 * a branch does, or is "ret" for a `return`. `null` if the trace doesn't have
 * that block.
 */
function jumpDestination(index, label) {
  const labels = labelsAround(index);
  const block = label === "ret" ? labels.at(-1) : labels[label];
  if (block === undefined) return null;

  if (/^loop\b/.test(trace[block].instr)) return nextIteration(block, index);
  return { block, landing: blockStartEnd[block] ?? block };
}

/*
 * The destination of a jump back to a loop from the step at `index`. After
 * the last iteration there's no next one: that's the widen that found so,
 * which has no `iteration`.
 */
function nextIteration(block, index) {
  const widens = blockWidens[block] ?? [];
  const position = widens.findIndex((widen) => widen > index);
  // The trace stops before the end of this iteration.
  if (position === -1) return { block, landing: block };

  const widen = widens[position];
  const next = widen + 1;
  const isLast =
    trace[widen].converged === true ||
    next >= trace.length ||
    next === blockStartEnd[block];
  return isLast
    ? { block, landing: widen }
    : { block, landing: next, iteration: position + 2 };
}

/*
 * The start of the block that comes before a step, leaving out those that the
 * pinned blocks hide. `index` itself if there's none.
 */
function findPreviousBlock(index) {
  for (let i = index - 1; i >= 0; i--) {
    if (trace[i].kind === "block_start" && isLeftByPins(i)) {
      return i;
    }
  }

  return index;
}
