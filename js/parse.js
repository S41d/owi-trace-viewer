/*
 * Reading a trace: the file itself, and the values and contexts that
 * Owi prints inside it. Nothing here depends on the page.
 */

/*
 * Each state section is serialized in its own shape (see
 * `assoc_of_state` in abstract_trace.ml): `stack` / `call_stack` as a
 * JSON array, `locals` as a JSON object keyed by local index, and
 * `globals` as a single string holding OCaml's printed form of the map.
 * Normalizing all three into one array of `{ key, text, term }` entries —
 * `text` and `term` coming from `parseValue`, and `key` being the index a map spells out explicitly, or `null` when
 * position is the only identity — lets the rest of the rendering code
 * stay unaware of the difference. Object keys come out in ascending
 * index order, which JS guarantees for integer-like keys.
 */
function normalizeValues(values) {
  if (values === null || values === undefined) {
    return values;
  }

  if (typeof values === "string") {
    return parseValueMap(values);
  }

  // `locals` is index-keyed (see above), so its entries carry that key
  // the same way a parsed `globals` map does; `stack` / `call_stack`
  // are plain arrays with no identity beyond position.
  if (Array.isArray(values)) {
    return values.map((value) => ({ key: null, ...parseValue(value) }));
  }

  return Object.entries(values).map(([key, value]) => ({
    key,
    ...parseValue(value),
  }));
}

/*
 * Splits a printed value into its readable part and the name of the Codex
 * term behind it, which is also its name in the context:
 *
 *   "i32 <(B:18)> (value {0; 2})"  ->  text "i32 {0; 2}", term "B:18"
 *   "i32 (bin32 2) (value {2})"    ->  text "i32 {2}",    term null
 *
 * A constant's term is the constant itself, which the context doesn't list.
 * Values printed without their term ("i32 {0; 2}", as in older traces) are
 * kept as they are.
 */
function parseValue(printed) {
  const text = String(printed);
  const match = text.match(/^(\w+)\s+(<\(\w:\d+\)>|\(.*?\))\s+\(value\s+(.*)\)$/s);
  if (!match) return { text, term: null };

  const [, type, symbol, value] = match;
  return {
    text: `${type} ${value}`,
    term: symbol.match(/^<\((.*)\)>$/)?.[1] ?? null,
  };
}

/*
 * Parses a printed map — "{0 -> i32 ...; 1 -> i64 ...}", the form
 * `globals` arrives in — into its entries.
 *
 * Splitting can't just be `split(";")` / `split("->")`: a value is
 * itself a printed symbolic expression that can carry nested brackets
 * ("i32 {0}", "(i32.add {0} {1})"), so separators only count at bracket
 * depth 0.
 */
function parseValueMap(text) {
  const trimmed = text.trim();
  const body =
    trimmed.startsWith("{") && trimmed.endsWith("}")
      ? trimmed.slice(1, -1)
      : trimmed;

  if (body.trim() === "") return [];

  return splitTopLevel(body, ";").map((entry) => {
    const [key, value] = splitTopLevelOnce(entry, "->");

    // An entry that isn't a "key -> value" binding at all (an
    // unexpected printer format) is still worth showing verbatim.
    return value === null
      ? { key: null, ...parseValue(entry.trim()) }
      : { key: key.trim(), ...parseValue(value.trim()) };
  });
}

/*
 * Bracket nesting depth change at `char`, shared by the two splitters
 * below. Quoting isn't handled — printed values are bare symbolic
 * terms, never strings.
 */
function depthDelta(char) {
  if (char === "{" || char === "(" || char === "[") return 1;
  if (char === "}" || char === ")" || char === "]") return -1;
  return 0;
}

function splitTopLevel(text, separator) {
  const parts = [];
  let depth = 0;
  let start = 0;

  for (let i = 0; i < text.length; i++) {
    if (depth === 0 && text.startsWith(separator, i)) {
      parts.push(text.slice(start, i));
      i += separator.length - 1;
      start = i + 1;
      continue;
    }

    depth += depthDelta(text[i]);
  }

  parts.push(text.slice(start));
  return parts;
}

/*
 * Like `splitTopLevel`, but stops at the first separator and returns
 * `[before, after]` — or `[text, null]` when there is none, so callers
 * can tell "no separator" apart from "empty right-hand side".
 */
function splitTopLevelOnce(text, separator) {
  let depth = 0;

  for (let i = 0; i < text.length; i++) {
    if (depth === 0 && text.startsWith(separator, i)) {
      return [text.slice(0, i), text.slice(i + separator.length)];
    }

    depth += depthDelta(text[i]);
  }

  return [text, null];
}

/*
 * `jts` is serialized as a JSON object mapping each branch target's
 * label to the list of abstract states reached there (see
 * `json_of_jump_map`), rather than the {label, states} array the UI
 * expects. Wast events don't have a `jts` field at all.
 */
function normalizeJts(jts) {
  if (jts === null || jts === undefined || Array.isArray(jts)) {
    return jts;
  }

  return Object.entries(jts).map(([label, states]) => ({ label, states }));
}

/*
 * Parses a printed context, "Context{id=4, <(B:18)> -> {0; 2} ...}", into
 * its id and its `{ term, value }` entries. Entries are separated by ";" or
 * a newline depending on their type, so they're split on where the next one
 * starts instead. `null` if the text isn't in this form.
 */
function parseContext(text) {
  const match = text.trim().match(/^Context\{id=(\d+),\s*(.*)\}$/s);
  if (!match) return null;

  const [, id, rawBody] = match;
  const body = rawBody.trim();
  if (body === "<empty>") return { id, entries: [] };

  const starts = [...body.matchAll(/<\((\w:\d+)\)> -> /g)];
  if (starts.length === 0 || starts[0].index !== 0) return null;

  const entries = starts.map((start, i) => ({
    term: start[1],
    value: body
      .slice(start.index + start[0].length, starts[i + 1]?.index)
      .trim()
      .replace(/;$/, ""),
  }));

  return { id, entries };
}

/*
 * Parses a trace file's text. Owi writes JSON Lines: a metadata line,
 * then one event per line (see abstract_trace.ml). Older traces are a
 * single JSON document instead, either `{ metadata, events }` or a bare
 * array of events.
 */
function parseTrace(text) {
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed) || Array.isArray(parsed?.events)) return parsed;
  } catch {
    // More than one JSON value: not a single document, so read it as lines.
  }

  const records = [];
  text.split("\n").forEach((line, i) => {
    if (line.trim() === "") return;

    try {
      records.push(JSON.parse(line));
    } catch (error) {
      throw new Error(`line ${i + 1}: ${error.message}`);
    }
  });

  // Only events have a `kind`; the metadata line doesn't.
  const hasMetadata = records.length > 0 && !records[0]?.kind;
  const events = hasMetadata ? records.slice(1) : records;

  if (hasMetadata && records[0]?.version === undefined) {
    throw new Error("this doesn't look like an Owi trace.");
  }

  return events;
}
