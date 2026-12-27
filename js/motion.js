/*
 * Animations for what CSS can't do alone: most of the page is rebuilt when
 * something changes, so there's no "before" for a CSS transition to start
 * from. These measure where things were, let the change happen at once, then
 * slide them from the old place to the new one. Nothing waits for them.
 */

const MOTION = { duration: 200, easing: "cubic-bezier(0.25, 0.46, 0.45, 0.94)" };

const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

/*
 * Whether steps are going by too fast to animate each one (an arrow key held
 * down). `is-rapid` turns off the animations in style.css as well.
 */
let isRapid = false;

function setRapid(value) {
  isRapid = value;
  document.documentElement.classList.toggle("is-rapid", value);
}

function canAnimate() {
  return !isRapid && !reducedMotion.matches;
}

function slideFrom(element, x, y) {
  if (Math.abs(x) < 1 && Math.abs(y) < 1) return;
  element.animate(
    [{ transform: `translate(${x}px, ${y}px)` }, { transform: "none" }],
    MOTION,
  );
}

function fadeIn(element) {
  element.animate([{ opacity: 0 }, { opacity: 1 }], MOTION);
}

/*
 * Runs `update`, which rebuilds the trace list, then slides the rows that
 * are still there to their new place and fades in the new ones. Only for the
 * rows in view, so the length of the trace doesn't matter.
 */
function animateList(update) {
  if (!canAnimate()) {
    update();
    return;
  }

  const oldRows = visibleRows().map((row) => ({
    row,
    rect: row.getBoundingClientRect(),
  }));
  const rowTops = new Map(
    oldRows.map(({ row, rect }) => [row.dataset.index, rect.top]),
  );
  const tabs = activeTabs();

  update();

  // Measure everything before animating anything.
  const rows = visibleRows().map((row) => ({
    row,
    before: rowTops.get(row.dataset.index),
    top: row.getBoundingClientRect().top,
  }));
  const newTabs = activeTabs();

  // Loops that went to another iteration: their rows move as one page.
  const turnedPages = new Set();
  newTabs.forEach((tab, block) => {
    const oldTab = tabs.get(block);
    if (!oldTab || oldTab.position === tab.position) return;
    turnPage(oldTab, tab, oldRows);
    turnedPages.add(tab.page);
  });
  const isInTurnedPage = (element) =>
    [...turnedPages].some((page) => page.contains(element));

  rows.forEach(({ row, before, top }) => {
    if (isInTurnedPage(row)) return;
    if (before === undefined) fadeIn(row);
    else slideFrom(row, 0, before - top);
  });

  newTabs.forEach(({ tab, rect }, block) => {
    const before = tabs.get(block)?.rect;
    if (!before) {
      if (!isInTurnedPage(tab)) fadeIn(tab.closest(".loop-tab-bar"));
      return;
    }

    // The raised part of the tab, gliding over from the previous one.
    tab.animate(
      [
        {
          transform: `translate(${before.x - rect.x}px, ${before.y - rect.y}px)`,
          width: `${before.width}px`,
        },
        { transform: "none", width: `${rect.width}px` },
      ],
      { ...MOTION, pseudoElement: "::before" },
    );
  });
}

/*
 * The block being opened or closed, to go on from there if it's toggled
 * again before that's done: `blockIndex`, `animation`, and how much of the
 * block shows at its start and end (`from`, `to`).
 */
let movingBlock = null;

/*
 * How much of a block shows, if it's still opening or closing.
 */
function shownSoFar(blockIndex) {
  if (movingBlock?.blockIndex !== blockIndex) return null;
  const { animation, from, to } = movingBlock;
  if (animation.playState === "finished") return null;
  return from + (to - from) * animation.effect.getComputedTiming().progress;
}

/*
 * Runs `update`, which opens or closes a block in the trace list. What's
 * below the block slides down or up, and its contents show only as far as
 * that has left room for them, as if uncovered or covered by it.
 */
function animateBlock(blockIndex, update) {
  const list = $("traceList").getBoundingClientRect();
  // Of the row's own place, even if it's pinned.
  const rowBottom = () => {
    const row = findRow(blockIndex);
    return rowTop(row) + row.offsetHeight;
  };

  if (!canAnimate() || !findRow(blockIndex) || rowBottom() < list.top) {
    animateList(update);
    return;
  }

  const before = measureBlock(blockIndex);
  const bottomBefore = rowBottom();
  const interruptedAt = shownSoFar(blockIndex);

  update();

  const after = measureBlock(blockIndex);
  const scrolled = rowBottom() - bottomBefore;
  const isOpening = after.height > before.height;
  const { contents, top, height } = isOpening ? after : before;

  // Only what's in view has to move: a long block would go by too fast.
  const distance = Math.max(0, Math.min(height, list.bottom - top));
  const shownFrom = Math.min(
    distance,
    interruptedAt ?? (isOpening ? 0 : distance),
  );
  const shownTo = isOpening ? distance : 0;

  // What's below is at its new place already, which when opening is under
  // the whole block.
  const from = isOpening ? shownFrom - height : shownFrom;
  const to = isOpening ? shownTo - height : shownTo;

  // Everything after the block, on its own level and on those around it, as
  // long as it's in view at its highest point.
  const highest = Math.min(from, to);
  const below = [];
  const around = [];
  for (
    let element = after.contents;
    !element.matches(".trace-tree");
    element = element.parentElement
  ) {
    if (element !== after.contents) around.push(element);
    let next = element.nextElementSibling;
    while (next && next.getBoundingClientRect().top + highest < list.bottom) {
      below.push(next);
      next = next.nextElementSibling;
    }
  }

  below.forEach((element) => {
    highlightFirstRows(element);
    element.animate(
      [
        { transform: `translateY(${from}px)` },
        { transform: `translateY(${to}px)` },
      ],
      MOTION,
    );
  });

  // Turns the arrow along.
  const chevron = findRow(blockIndex).querySelector(".chevron");
  const turned = distance > 0 ? shownFrom / distance : isOpening ? 0 : 1;
  const animation = chevron.animate(
    [{ transform: `rotate(${turned * 90}deg)` }, {}],
    MOTION,
  );
  movingBlock = { blockIndex, animation, from: shownFrom, to: shownTo };

  // Closing a block at the end of the list can scroll it.
  slideFrom(document.querySelector(".trace-tree"), 0, -scrolled);

  // Hides everything but the first `shown` pixels of the block. The sides
  // have room for what sticks out.
  const showing = (shown) => ({
    clipPath: `inset(0 -20px ${height - shown}px -20px)`,
  });

  if (isOpening) {
    // Also what's around it, for the guide lines to grow along.
    [contents, ...around].forEach((element) => {
      element.animate([showing(shownFrom), showing(shownTo)], MOTION);
    });
  } else if (contents.querySelectorAll(".trace-row").length <= 1000) {
    // Just removed: put back until it's covered. Not a very long one, which
    // would take longer to put back than to cover.
    contents.classList.add("is-leaving");
    contents.inert = true;
    contents.style.width = `${before.width}px`;
    after.contents.after(contents);
    contents.animate([showing(shownFrom), showing(shownTo)], {
      ...MOTION,
      fill: "forwards",
    }).onfinish = () => contents.remove();
  }
}

/*
 * Colors the rows of something that slides through the view, which may not
 * have been in view for `highlightVisibleRows`. No more than fit in it.
 */
function highlightFirstRows(element) {
  if (isLongTrace()) return;
  const rows = element.matches(".trace-row")
    ? [element]
    : [...element.querySelectorAll(".trace-row")].slice(0, 50);
  rows.forEach((row) => highlightNow(row.querySelector(".instr")));
}

/*
 * A block's contents, which come right after its start row.
 */
function measureBlock(blockIndex) {
  const contents = findRow(blockIndex).nextElementSibling;
  const { top, width, height } = contents.getBoundingClientRect();
  return { contents, top, width, height };
}

/*
 * Slides an iteration's rows in, from the side its tab is on, while those of
 * the previous iteration leave by the other side.
 */
function turnPage(oldTab, newTab, oldRows) {
  // A whole page's width, so that the two never overlap: iterations mostly
  // have the same instructions, which would blur into each other.
  const direction = Math.sign(newTab.position - oldTab.position);
  const distance =
    direction * Math.max(oldTab.pageRect.width, newTab.pageRect.width);
  const timing = { ...MOTION, duration: 280 };

  // The old rows were just removed. Put back the ones that were in view,
  // exactly where they were, until they've left.
  const leaving = div({ class: "loop-tab-page is-leaving", inert: true });
  oldRows
    .filter(({ row }) => oldTab.page.contains(row))
    .forEach(({ row, rect }) => {
      row.style.top = `${rect.top - oldTab.pageRect.top}px`;
      row.style.left = `${rect.left - oldTab.pageRect.left}px`;
      row.style.width = `${rect.width}px`;
      row.classList.remove("active");
      leaving.append(row);
    });
  newTab.page.after(leaving);

  // Not 0 if the old rows were still sliding in themselves.
  const start = oldTab.pageOffset;
  newTab.page.parentElement.classList.add("is-turning");

  leaving.animate(
    [
      { transform: `translateX(${start}px)` },
      { transform: `translateX(${-distance}px)` },
    ],
    timing,
  ).onfinish = () => {
    leaving.remove();
    newTab.page.parentElement.classList.remove("is-turning");
  };

  newTab.page.animate(
    [{ transform: `translateX(${start + distance}px)` }, {}],
    timing,
  );
}

/*
 * The open tab of each loop, by the loop's block index, with the page of
 * rows it shows. `rect` is relative to the tab bar, which can itself move.
 */
function activeTabs() {
  return new Map(
    [
      ...document.querySelectorAll(
        ".block-children:not(.is-leaving) .loop-tab.active",
      ),
    ].map((tab) => {
      const bar = tab.closest(".loop-tab-bar").getBoundingClientRect();
      const { x, y } = tab.getBoundingClientRect();
      // Its raised part can still be on its way.
      const pill = getComputedStyle(tab, "::before");
      const moved = new DOMMatrix(pill.transform);
      const block = tab.closest(".block-children").dataset.blockIndex;
      const page = tab
        .closest(".loop-tab-group")
        .querySelector(".loop-tab-page");
      return [
        block,
        {
          tab,
          rect: {
            x: x - bar.x + moved.e,
            y: y - bar.y + moved.f,
            width: parseFloat(pill.width),
          },
          position: [...tab.parentElement.children].indexOf(tab),
          page,
          pageRect: page.getBoundingClientRect(),
          pageOffset: new DOMMatrix(getComputedStyle(page).transform).e,
        },
      ];
    }),
  );
}

/*
 * Runs `update`, which fills in the details panel, then slides its cards to
 * their new place. Cards that weren't shown before fade in by CSS.
 */
function animateCards(update) {
  document.querySelector(".value.is-flying")?.remove();

  if (!canAnimate()) {
    update();
    return;
  }

  const cards = [...document.querySelectorAll("#details .state-card")];
  const isShown = (card) => card.offsetParent !== null;
  const tops = new Map(
    cards.filter(isShown).map((card) => [card, card.getBoundingClientRect().top]),
  );
  const oldStack = measureStack();
  const oldSelected = selected;
  const oldVariables = measureVariables();

  update();

  if (oldStack.isShown) {
    const before = { stack: oldStack, variables: oldVariables };
    const after = { stack: measureStack(), variables: measureVariables() };
    const step = stepBetween(oldSelected, selected);

    // What the instruction did to the top of the stack, if there's a way to
    // show it. Otherwise values are just pushed and popped.
    const isMerging = step !== null && mergeValues(step, before, after);
    const isFlying = step !== null && flyVariable(step, before, after);

    moveStack(before.stack, after.stack, { isMerging, isFlying });
  }

  cards
    .filter((card) => tops.has(card) && isShown(card))
    .map((card) => [card, tops.get(card) - card.getBoundingClientRect().top])
    .forEach(([card, distance]) => slideFrom(card, 0, distance));
}

/*
 * The values on the stack from the bottom up, with where each one is in the
 * list. The bottom is what stays put when values are pushed and popped.
 */
function measureStack() {
  const list = $("stack");
  const listRect = list.getBoundingClientRect();
  const values = [
    ...list.querySelectorAll(".value:not(.empty-value, .is-leaving)"),
  ];

  return {
    isShown: list.offsetParent !== null,
    values: values.reverse().map((element) => {
      const rect = element.getBoundingClientRect();
      return {
        element,
        rect,
        top: rect.top - listRect.top,
        bottom: rect.bottom - listRect.top,
      };
    }),
  };
}

/*
 * Pushed values come in over the top edge of the list and popped ones leave
 * by it, while the values below move down or up to make place. With
 * `isFlying` or `isMerging`, the ones on top are taken care of already.
 */
function moveStack(
  { values: before },
  { values: after },
  { isFlying, isMerging },
) {
  const kept = Math.min(before.length, after.length) - (isMerging ? 1 : 0);
  const pushed = after.slice(kept);
  const popped = before.slice(kept);

  after.slice(0, kept).forEach(({ element, top }, position) => {
    slideFrom(element, 0, before[position].top - top);
  });

  if (isFlying || isMerging) return;

  // Far enough for the lowest one to be out of view as well, which is a bit
  // past the edge (see `#stack` in style.css).
  const outOfView = ([lowest]) => -(lowest.bottom + 6);

  pushed.forEach(({ element }) => slideFrom(element, 0, outOfView(pushed)));

  popped.forEach(({ element, top }) => {
    putBack(element, top, $("stack"));
    element.animate(
      [{}, { transform: `translateY(${outOfView(popped)}px)` }],
      { ...MOTION, fill: "forwards" },
    ).onfinish = () => element.remove();
  });
}

/*
 * Puts a value that was just removed with the previous step back where it
 * was in its list, on top of the current ones, until it has left.
 */
function putBack(element, top, list) {
  element.classList.remove("added", "changed");
  element.classList.add("is-leaving");
  element.inert = true;
  element.style.top = `${top}px`;
  list.append(element);
}

/*
 * The locals and globals by section and index ("local 0"), with where they
 * are on the screen.
 */
function measureVariables() {
  return new Map(
    ["local", "global"].flatMap((section) =>
      [...$(`${section}s`).querySelectorAll(".value:not(.is-leaving)")].map(
        (element) => [
          `${section} ${element.querySelector(".value-key")?.textContent}`,
          { element, rect: element.getBoundingClientRect() },
        ],
      ),
    ),
  );
}

/*
 * The instruction between two steps right next to each other, or `null`:
 * its index, its trace `event`, and whether it's done (`isForward`) or
 * undone by going from one to the other.
 */
function stepBetween(oldIndex, newIndex) {
  if (Math.abs(newIndex - oldIndex) !== 1) return null;

  const index = Math.max(oldIndex, newIndex);
  const event = trace[index];
  if (event.kind !== "step" || isWastEvent(event)) return null;
  return { index, event, isForward: newIndex > oldIndex };
}

const FLIGHT = { duration: 300, easing: "ease-in-out" };

/*
 * Flies a value between the stack and the local or global that an
 * instruction reads or writes. `before` and `after` are both sides as
 * measured around the step. Returns whether it does: not for another
 * instruction, or if an end of the way isn't in view.
 */
function flyVariable({ event, isForward }, before, after) {
  const match = event.instr.match(/^(local|global)\.(get|set|tee) (\S+)$/);
  if (!match) return false;

  // Going back a step undoes it, the other way.
  const [, section, action, index] = match;
  const variable = `${section} ${index}`;
  const toStack = (action === "get") === isForward;

  const top = ({ stack }) => stack.values.at(-1);
  const source = toStack ? before.variables.get(variable) : top(before);
  const target = toStack ? top(after) : after.variables.get(variable);
  if (![source, target].every((end) => end && isOnScreen(end.rect))) return false;

  const { flying, flight } = fly(
    (toStack ? source : target).element,
    source.rect,
    target.rect,
  );

  // The variable's side of the value has its index, which the stack's
  // doesn't: that shrinks away or grows on the way.
  const keySizes = [{ fontSize: "0" }, { fontSize: "1em" }];
  flying
    .querySelector(".value-key")
    .animate(toStack ? keySizes.reverse() : keySizes, {
      ...FLIGHT,
      fill: "forwards",
    });

  // Undoing a `get` or `tee` takes it back to where it still is. Otherwise,
  // where it lands stays as it was until then.
  const isNew = isForward || action === "set";
  land(target.element, { isNew });

  const replaced = isNew && !toStack && before.variables.get(variable)?.element;
  if (replaced) {
    putBack(replaced, target.element.offsetTop, target.element.parentElement);
    flight.addEventListener("finish", () => replaced.remove());
  }

  return true;
}

/*
 * Moves a copy of a value from one place on the screen to another, above
 * the cards. Returns the copy (`flying`), which is removed when it arrives,
 * and the animation that moves it (`flight`).
 */
function fly(element, from, to) {
  const flying = element.cloneNode(true);
  flying.classList.remove("added", "changed");
  flying.classList.add("is-flying");
  flying.inert = true;
  document.body.append(flying);

  const at = ({ x, y, width }) => ({
    transform: `translate(${x}px, ${y}px)`,
    width: `${width}px`,
  });
  // The shadow is gone by the end, for it to look like what it lands on.
  const flight = flying.animate(
    [at(from), { ...at(to), boxShadow: "0 0 0 0 transparent" }],
    { ...FLIGHT, fill: "forwards" },
  );
  flight.addEventListener("finish", () => flying.remove());
  return { flying, flight };
}

/*
 * What happens where a value lands: it isn't there before that if it `isNew`,
 * and gets the colors of its highlight only afterwards. At the moment it
 * lands it looks like the copy, so there's no telling them apart.
 */
function land(element, { isNew }) {
  if (isNew) element.animate([{ opacity: 0 }, { opacity: 0 }], FLIGHT);

  element.style.animation = "none";
  element.animate(
    [
      { background: "var(--surface-inset)", outlineColor: "transparent" },
      {},
    ],
    { duration: 200, delay: FLIGHT.duration, fill: "backwards" },
  );
}

/*
 * Moves the operands of an instruction like `i32.add` together into its
 * result, or back out of it. Returns whether it does: not for an instruction
 * that doesn't turn values on the stack into another one.
 */
function mergeValues({ index, event, isForward }, before, after) {
  if (/^(local|global|br_)/.test(event.instr)) return false;

  const operandCount = consumedValues(
    event.instr,
    stateAfter(index - 1),
    stateAfter(index),
  ).length;
  const [full, merged] = isForward
    ? [before.stack.values, after.stack.values]
    : [after.stack.values, before.stack.values];
  const hasResult = merged.length === full.length - operandCount + 1;
  if (operandCount === 0 || !hasResult) return false;

  const operands = full.slice(-operandCount);
  const result = merged.at(-1);
  const together = ({ top }) => `translateY(${result.top - top}px)`;

  if (isForward) {
    // The result's box comes in over the operands', which stay until it's
    // solid, for the place never to look empty. Their texts do take turns,
    // or they would show through each other.
    operands.forEach((operand) => {
      putBack(operand.element, operand.top, $("stack"));
      operand.element.animate(
        [
          { transform: "none" },
          { transform: together(operand), offset: 0.6 },
          { transform: together(operand), opacity: 1, offset: 0.7 },
          { transform: together(operand), opacity: 0 },
        ],
        { ...FLIGHT, fill: "forwards" },
      ).onfinish = () => operand.element.remove();
      fadeText(operand.element, [1, 1, 0, 0], [0, 0.5, 0.65, 1]);
    });
    result.element.style.zIndex = 1;
    result.element.animate(
      { opacity: [0, 0, 1, 1], offset: [0, 0.55, 0.7, 1] },
      FLIGHT,
    );
    fadeText(result.element, [0, 0, 1, 1], [0, 0.65, 0.85, 1]);
    // Its highlight, once it's there.
    result.element.style.animationDelay = `${FLIGHT.duration * 0.7}ms`;
  } else {
    putBack(result.element, result.top, $("stack"));
    result.element.animate([{ opacity: 1 }, { opacity: 0, offset: 0.3 }, { opacity: 0 }], {
      ...FLIGHT,
      fill: "forwards",
    }).onfinish = () => result.element.remove();
    operands.forEach((operand) => {
      operand.element.animate(
        [{ transform: together(operand) }, { transform: "none" }],
        FLIGHT,
      );
    });
  }

  return true;
}

/*
 * Changes how much of a value's text shows, but not of its box.
 */
function fadeText(element, opacity, offset) {
  [...element.children].forEach((child) => {
    child.animate({ opacity, offset }, { ...FLIGHT, fill: "forwards" });
  });
}

function isOnScreen({ top, bottom, height }) {
  const panel = $("details").parentElement.getBoundingClientRect();
  // Stays over the top of the panel.
  const header = document
    .querySelector(".instruction-header")
    .getBoundingClientRect();
  return (
    height > 0 &&
    top >= Math.max(header.bottom, 0) &&
    bottom <= Math.min(panel.bottom, innerHeight)
  );
}
