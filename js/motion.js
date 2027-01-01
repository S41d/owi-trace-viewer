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
 * Ends what `animateList` is still moving, for the next change to start from rows
 * at rest. Blocks that are opening or closing go on: they don't get in the way.
 */
function settleList() {
  const list = $("traceList");
  list.getAnimations({ subtree: true }).forEach((animation) => {
    const isBlock = animation.id === "block";
    if (!isBlock && !(animation instanceof CSSTransition)) animation.cancel();
  });
  list
    .querySelectorAll(".loop-tab-page.is-leaving")
    .forEach((element) => element.remove());
  list
    .querySelectorAll(".is-turning")
    .forEach((element) => element.classList.remove("is-turning"));
}

/*
 * Runs `update`, which changes the trace list, then slides the rows that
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

  settleList();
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
 * Runs `update`, which opens or closes a block in the trace list, then has the
 * block grow from nothing, or shrink to it. The rows below move along with it
 * by themselves, as do the blocks around it.
 *
 * Nothing is moved by a transform here: each row and each block around would
 * need a layer of its own, and in deep blocks that's more than browsers can draw
 * in time, which leaves parts of the list blank for a moment.
 */
function animateBlock(blockIndex, update) {
  if (!canAnimate()) {
    update();
    return;
  }

  const list = $("traceList");
  const row = findRow(blockIndex);
  const old = row.nextElementSibling;
  // Still closing from before: go on from there.
  const closing = old.nextElementSibling?.matches(".is-leaving")
    ? old.nextElementSibling
    : null;
  const shown = (closing ?? old).getBoundingClientRect().height;
  const scrolled = list.scrollTop;
  // How much of the contents went by under the start row, if that's pinned.
  const passed = row.getBoundingClientRect().top - rowTop(row);

  settleList();
  closing?.remove();
  // Still opening from before.
  old.getAnimations().forEach((animation) => {
    if (animation.id === "block") animation.cancel();
  });
  update();

  const contents = row.nextElementSibling;
  const isOpening = !collapsedBlocks.has(blockIndex);
  const scrollTarget = list.scrollTop;
  const moving = isOpening ? contents : old;

  if (isOpening) {
    list.scrollTop = scrolled;
  } else {
    // Just removed: put back until it's gone, without what was out of view
    // above it.
    old.classList.add("is-leaving");
    old.inert = true;
    old.querySelector(".block-children-inner").style.marginTop = `${-passed}px`;
    contents.after(old);
    list.scrollTop = scrolled - passed;
  }

  // Only what's in view has to move: a long block would go by too fast.
  const { top, height } = moving.getBoundingClientRect();
  const inView = Math.max(0, list.getBoundingClientRect().bottom - top);
  const from = Math.max(0, Math.min(isOpening ? shown : shown - passed, inView));
  const to = isOpening ? Math.min(height, inView) : 0;

  moving.classList.add("is-moving");
  const animation = moving.animate(
    [{ height: `${from}px` }, { height: `${to}px` }],
    { ...MOTION, id: "block", fill: isOpening ? "none" : "forwards" },
  );
  animation.onfinish = () => {
    if (isOpening) moving.classList.remove("is-moving");
    else moving.remove();
  };

  // The start row wasn't entirely in view. Closing the end of the list scrolls
  // it by itself.
  if (scrollTarget > scrolled || (isOpening && scrollTarget < scrolled)) {
    list.scrollTo({ top: scrollTarget, behavior: "smooth" });
  }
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
  // It may not be done with what the previous step did to it.
  element.getAnimations({ subtree: true }).forEach((animation) => {
    if (animation instanceof CSSAnimation || animation instanceof CSSTransition) return;
    animation.cancel();
  });
  element.classList.remove("added", "changed");
  element.classList.add("is-leaving");
  element.inert = true;
  element.style.top = `${top}px`;
  // It can still have the one from when it was a result (see `mergeValues`).
  element.style.zIndex = "";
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
  highlightAfter(element, FLIGHT.duration);
}

/*
 * Keeps a value's highlight for when it's in place, after `delay`, and then
 * brings it in gradually.
 */
function highlightAfter(element, delay) {
  element.style.animation = "none";
  element.animate(
    [
      { background: "var(--surface-inset)", outlineColor: "transparent" },
      {},
    ],
    { duration: 200, delay, fill: "backwards" },
  );
}

/*
 * How operands become their result: they move together (`MERGE`), and while
 * the last of that slows down, the result starts to show (`DISSOLVE`).
 */
const MERGE = { duration: 220, easing: "ease-in-out" };

const DISSOLVE = { duration: 140, delay: 170 };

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
  // The operand that's already where the result goes, on top of the others.
  const topOperand = operands.at(-1);

  // The others are cut off where they'd stick out from under what covers them.
  const covered = Math.min(result.rect.height, topOperand.rect.height);
  const moves = (operand) => {
    const { top, rect } = operand;
    const hidden = operand === topOperand ? 0 : Math.max(0, rect.height - covered);
    return [
      { transform: "none", clipPath: "inset(0)" },
      {
        transform: `translateY(${result.top - top}px)`,
        clipPath: `inset(0 0 ${hidden}px)`,
      },
    ];
  };

  // The boxes are opaque and look the same without their highlights. So with
  // the new value on top of the old one, only the text seems to change, and
  // the place never looks empty.
  if (isForward) {
    operands.forEach((operand) => {
      putBack(operand.element, operand.top, $("stack"));
      operand.element.animate(moves(operand), { ...MERGE, fill: "forwards" });
    });

    // Over the operands, which were added after it.
    result.element.style.zIndex = 1;
    highlightAfter(result.element, DISSOLVE.delay + DISSOLVE.duration);
    turnInto(topOperand.element, result.element, DISSOLVE, () =>
      operands.forEach(({ element }) => element.remove()),
    );
  } else {
    // The same backwards.
    putBack(result.element, result.top, $("stack"));
    result.element.style.zIndex = 1;
    const delay = DISSOLVE.delay + DISSOLVE.duration - MERGE.duration;
    operands.forEach((operand) => {
      operand.element.animate(moves(operand).reverse(), {
        ...MERGE,
        delay,
        fill: "backwards",
      });
      highlightAfter(operand.element, delay + MERGE.duration);
    });
    topOperand.element.style.zIndex = 2;
    turnInto(result.element, topOperand.element, { ...DISSOLVE, delay: 0 }, () =>
      result.element.remove(),
    );
  }

  return true;
}

/*
 * Changes the value `from` into `to`, which is in the same place on top of it.
 * What their texts have in common stays, or slides to its new place, and the
 * rest fades. All of it does if one of the texts is on several lines, as its
 * parts could wrap differently. `whenDone` has to remove `from`.
 */
function turnInto(from, to, timing, whenDone) {
  const options = { ...timing, easing: "ease-in-out", fill: "both" };
  const [oldText, newText] = [from, to].map((value) =>
    value.querySelector(".value-text"),
  );
  const isOneLine = (text) => text.getClientRects().length === 1;

  // One of them can be taller, with its name on a line of its own.
  from.animate(
    [from, to].map(({ offsetHeight }) => ({
      boxSizing: "border-box",
      height: `${offsetHeight}px`,
    })),
    options,
  );

  if (![oldText, newText].every(isOneLine)) {
    to.animate([{ opacity: 0 }, { opacity: 1 }], {
      ...options,
      fill: "backwards",
    }).onfinish = whenDone;
    return;
  }

  const oldParts = splitText(oldText);
  const newParts = splitText(newText);
  const pairs = commonParts(oldParts, newParts);
  const [oldName, newName] = [from, to].map((value) =>
    value.querySelector(".term-name"),
  );
  const areNamed = Boolean(oldName && newName);

  // Measure everything before animating anything.
  const distance = (a, b) => {
    const [start, end] = [a, b].map((part) => part.getBoundingClientRect());
    return `translate(${end.x - start.x}px, ${end.y - start.y}px)`;
  };
  const slides = [...pairs].map(([newPart, oldPart]) => ({
    newPart,
    oldPart,
    transform: distance(newPart, oldPart),
  }));
  const nameSlides = areNamed && [distance(oldName, newName), distance(newName, oldName)];

  // Only the new one of the two shows, from the start.
  slides.forEach(({ newPart, oldPart, transform }) => {
    oldPart.style.opacity = 0;
    newPart.animate([{ transform }, { transform: "none" }], options);
  });

  const kept = new Set(pairs.values());
  oldParts
    .filter((part) => !kept.has(part))
    .forEach((part) => part.animate([{ opacity: 1 }, { opacity: 0 }], options));
  newParts
    .filter((part) => !pairs.has(part))
    .forEach((part) => part.animate([{ opacity: 0 }, { opacity: 1 }], options));

  // Names move along with the text, changing on the way.
  oldName?.animate(
    [
      { opacity: 1, transform: "none" },
      { opacity: 0, transform: areNamed ? nameSlides[0] : "none" },
    ],
    options,
  );
  newName?.animate(
    [
      { opacity: 0, transform: areNamed ? nameSlides[1] : "none" },
      { opacity: 1, transform: "none" },
    ],
    options,
  );

  // The old value's box shows through until then. This comes after (and so
  // wins over) the background that `highlightAfter` sets.
  to.animate(
    [
      { background: "transparent", borderLeftColor: "transparent" },
      { background: "transparent" },
    ],
    { ...options, fill: "backwards" },
  ).onfinish = () => {
    // Unless another step has taken it apart again.
    if (newParts[0]?.parentElement === newText) {
      newText.textContent = newText.textContent;
    }
    whenDone();
  };
}

/*
 * Puts the numbers, words and symbols of a text in elements of their own,
 * which can be moved, and returns those.
 */
function splitText(element) {
  const parts = [];
  const nodes = element.textContent
    .split(/(\s+|\.\.|\w+(?:\.\w+)?)/)
    .flatMap((text) => (/^[\w.\s]/.test(text) ? [text] : [...text]))
    .map((text) => {
      if (text.trim() === "") return text;
      const part = span({ class: "text-part" }, text);
      parts.push(part);
      return part;
    });
  element.replaceChildren(...nodes);
  return parts;
}

/*
 * The most parts that two texts have in common in the same order (their
 * longest common subsequence), as a map from the new ones to the old.
 */
function commonParts(oldParts, newParts) {
  const isSame = (i, j) => oldParts[i].textContent === newParts[j].textContent;

  // How many there are from the i-th old and j-th new part on.
  const counts = Array.from({ length: oldParts.length + 1 }, () =>
    new Array(newParts.length + 1).fill(0),
  );
  for (let i = oldParts.length - 1; i >= 0; i--) {
    for (let j = newParts.length - 1; j >= 0; j--) {
      counts[i][j] = isSame(i, j)
        ? counts[i + 1][j + 1] + 1
        : Math.max(counts[i + 1][j], counts[i][j + 1]);
    }
  }

  const pairs = new Map();
  let i = 0;
  let j = 0;
  while (i < oldParts.length && j < newParts.length) {
    if (isSame(i, j)) pairs.set(newParts[j++], oldParts[i++]);
    else if (counts[i + 1][j] >= counts[i][j + 1]) i++;
    else j++;
  }
  return pairs;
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
