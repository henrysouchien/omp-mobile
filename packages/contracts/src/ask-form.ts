import type { PendingQuestion } from "./omp";

/**
 * HTML `<form>` parser and answer formatter mirroring oh-my-pi 19.0's `packages/tui/src/html-form/{parse,data}.ts`
 * and `packages/coding-agent/src/tools/ask.ts` (`ask-result.md`). Shared by the OMP extension bridge (to validate
 * and format phone answers identically to native `AskTool`) and the companion (to project pending prompts and
 * transcript cards from raw `ask({ html })` tool calls).
 */

export const HTML_FORM_OTHER_LABEL = "Other";

export interface HtmlFormOption {
  value: string;
  label: string;
  checked: boolean;
  disabled: boolean;
}

export interface HtmlFormChoiceField {
  kind: "choice";
  name: string;
  multi: boolean;
  select: boolean;
  other: boolean;
  label: string;
  options: HtmlFormOption[];
  required: boolean;
  /** Question text matching OMP's `fieldQuestions` (`Op`). */
  question: string;
  /** Section legend when distinct from `question`. */
  header?: string;
  /** Form text that belongs to this field (OMP `fieldContexts`, ADR-002); absent when there is none. */
  context?: string;
}

export interface HtmlFormTextField {
  kind: "text";
  name: string;
  type: string;
  multiline: boolean;
  label: string;
  value: string;
  placeholder: string;
  required: boolean;
  min?: number;
  max?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  /** Question text matching OMP's `fieldQuestions` (`Op`). */
  question: string;
  /** Section legend when distinct from `question`. */
  header?: string;
  /** Form text that belongs to this field (OMP `fieldContexts`, ADR-002); absent when there is none. */
  context?: string;
}

export type HtmlFormField = HtmlFormChoiceField | HtmlFormTextField;

export interface ParsedHtmlForm {
  fields: HtmlFormField[];
  hidden: Array<[string, string]>;
}

export interface HtmlFormAnswerSummary {
  name: string;
  question: string;
  answer: string;
}

export interface HtmlFormOptionNote {
  name: string;
  question: string;
  option: string;
  value: string;
  text: string;
}

// ---------------------------------------------------------------------------------------------------------------
// Minimal zero-dependency HTML DOM for form parsing (mirrors OMP's parse.ts tag sets).

const IGNORED_TAGS: Record<string, true> = {
  button: true,
  head: true,
  iframe: true,
  link: true,
  meta: true,
  noscript: true,
  script: true,
  style: true,
  template: true,
  title: true,
};

const RAW_TEXT_TAGS: Record<string, true> = {
  script: true,
  style: true,
  textarea: true,
  title: true,
};

const VOID_TAGS: Record<string, true> = {
  area: true,
  base: true,
  br: true,
  col: true,
  embed: true,
  hr: true,
  img: true,
  input: true,
  link: true,
  meta: true,
  param: true,
  source: true,
  track: true,
  wbr: true,
};

const BLOCK_TAGS: Record<string, true> = {
  address: true,
  article: true,
  aside: true,
  blockquote: true,
  dd: true,
  details: true,
  div: true,
  dl: true,
  dt: true,
  figure: true,
  figcaption: true,
  footer: true,
  header: true,
  li: true,
  main: true,
  nav: true,
  p: true,
  section: true,
};

const HEADING_TAGS: Record<string, true> = {
  h1: true,
  h2: true,
  h3: true,
  h4: true,
  h5: true,
  h6: true,
  summary: true,
};

const IGNORED_INPUT_TYPES: Record<string, true> = {
  button: true,
  file: true,
  image: true,
  reset: true,
  submit: true,
};

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  mdash: "\u2014",
  ndash: "\u2013",
  hellip: "\u2026",
  rarr: "\u2192",
  larr: "\u2190",
  middot: "\u00b7",
  bull: "\u2022",
  copy: "\u00a9",
};

function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (full, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? full;
  });
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

interface TextNode {
  kind: "text";
  data: string;
}

interface ElementNode {
  kind: "element";
  tag: string;
  attrs: Map<string, string>;
  children: DomNode[];
  parent: ElementNode | null;
}

type DomNode = TextNode | ElementNode;

function parseAttrs(raw: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const re = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw)) !== null) {
    const name = match[1]?.toLowerCase();
    if (!name) continue;
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    if (!attrs.has(name)) attrs.set(name, decodeEntities(value));
  }
  return attrs;
}

function parseDom(html: string): ElementNode {
  const root: ElementNode = { kind: "element", tag: "#root", attrs: new Map(), children: [], parent: null };
  const stack: ElementNode[] = [root];
  const len = html.length;
  let i = 0;

  const pushText = (data: string) => {
    if (!data) return;
    stack[stack.length - 1]!.children.push({ kind: "text", data: decodeEntities(data) });
  };

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt < 0) {
      pushText(html.slice(i));
      break;
    }
    if (lt > i) pushText(html.slice(i, lt));

    // HTML comment
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end < 0 ? len : end + 3;
      continue;
    }
    // DOCTYPE / processing instruction
    if (html.startsWith("<!", lt) || html.startsWith("<?", lt)) {
      const end = html.indexOf(">", lt + 2);
      i = end < 0 ? len : end + 1;
      continue;
    }
    // Closing tag
    if (html[lt + 1] === "/") {
      const end = html.indexOf(">", lt + 2);
      if (end < 0) break;
      const tag = html.slice(lt + 2, end).trim().toLowerCase();
      for (let s = stack.length - 1; s >= 1; s--) {
        if (stack[s]!.tag === tag) {
          stack.length = s;
          break;
        }
      }
      i = end + 1;
      continue;
    }
    // Opening tag
    const tagMatch = /^<([a-zA-Z][a-zA-Z0-9:-]*)/.exec(html.slice(lt));
    if (!tagMatch) {
      pushText("<");
      i = lt + 1;
      continue;
    }
    const tag = tagMatch[1]!.toLowerCase();
    // Scan for closing '>' respecting quoted attribute values
    let pos = lt + tagMatch[0].length;
    let quote: string | null = null;
    while (pos < len) {
      const ch = html[pos]!;
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        break;
      }
      pos++;
    }
    if (pos >= len) {
      pushText(html.slice(lt));
      break;
    }
    let attrRaw = html.slice(lt + tagMatch[0].length, pos);
    const selfClosing = attrRaw.trimEnd().endsWith("/");
    if (selfClosing) attrRaw = attrRaw.trimEnd().slice(0, -1);

    // Implicit close for common HTML shorthand (unclosed <option>, <p>, <li>, <td>/<th>)
    const top = stack[stack.length - 1]!;
    if (
      (tag === "option" && top.tag === "option") ||
      (tag === "li" && top.tag === "li") ||
      ((tag === "td" || tag === "th") && (top.tag === "td" || top.tag === "th")) ||
      (tag === "tr" && (top.tag === "tr" || top.tag === "td" || top.tag === "th")) ||
      (tag === "p" && top.tag === "p")
    ) {
      while (stack.length > 1) {
        const cur = stack[stack.length - 1]!.tag;
        if (tag === "tr" && (cur === "td" || cur === "th" || cur === "tr")) {
          stack.pop();
          if (cur === "tr") break;
        } else if (cur === tag || ((tag === "td" || tag === "th") && (cur === "td" || cur === "th"))) {
          stack.pop();
          break;
        } else {
          break;
        }
      }
    }

    const parent = stack[stack.length - 1]!;
    const el: ElementNode = { kind: "element", tag, attrs: parseAttrs(attrRaw), children: [], parent };
    parent.children.push(el);
    i = pos + 1;

    if (VOID_TAGS[tag] || selfClosing) continue;

    if (RAW_TEXT_TAGS[tag]) {
      const closeRe = new RegExp(`</${tag}\\s*>`, "i");
      const rest = html.slice(i);
      const m = closeRe.exec(rest);
      const inner = m ? rest.slice(0, m.index) : rest;
      if (inner) el.children.push({ kind: "text", data: tag === "textarea" ? decodeEntities(inner) : inner });
      i = m ? i + m.index + m[0].length : len;
      continue;
    }

    stack.push(el);
  }
  return root;
}

function findFirst(node: ElementNode, tag: string): ElementNode | undefined {
  for (const child of node.children) {
    if (child.kind !== "element") continue;
    if (child.tag === tag) return child;
    const found = findFirst(child, tag);
    if (found) return found;
  }
  return undefined;
}

function findAll(node: ElementNode, predicate: (el: ElementNode) => boolean, out: ElementNode[] = []): ElementNode[] {
  for (const child of node.children) {
    if (child.kind !== "element") continue;
    if (predicate(child)) out.push(child);
    findAll(child, predicate, out);
  }
  return out;
}

function isControl(el: ElementNode): boolean {
  return el.tag === "input" || el.tag === "select" || el.tag === "textarea";
}

function textContentOf(node: DomNode): string {
  if (node.kind === "text") return node.data;
  return node.children.map(textContentOf).join("");
}

function collapseWs(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function normalizeParagraph(text: string): string {
  return text.replace(/[^\S\n]+/g, " ").replace(/ ?\n ?/g, "\n").trim();
}

function extractLabelText(el: ElementNode): string {
  let buf = "";
  const walk = (node: DomNode) => {
    if (node.kind === "text") {
      buf += node.data;
      return;
    }
    const tag = node.tag;
    if (IGNORED_TAGS[tag] || isControl(node) || tag === "svg") return;
    if (tag === "br") {
      buf += "\n";
      return;
    }
    if (tag === "img") {
      buf += node.attrs.get("alt") ?? "";
      return;
    }
    if (BLOCK_TAGS[tag] || HEADING_TAGS[tag]) buf += " ";
    for (const child of node.children) walk(child);
  };
  for (const child of el.children) walk(child);
  return normalizeParagraph(buf);
}

function numAttr(el: ElementNode, name: string): number | undefined {
  const raw = el.attrs.get(name);
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Form parser (mirrors OMP 19.0 packages/tui/src/html-form/parse.ts + Op).

/**
 * `text`: a paragraph or heading, which may become the next field's question. `other`: any other content; a list,
 * preformatted text or a table without controls carries its plain text (OMP `blockText`), a picture or rule none.
 */
interface SectionBlock {
  kind: "text" | "other" | "field";
  text?: string;
  field?: HtmlFormField;
  /** A radio/checkbox group whose later options follow other blocks of its section: the index just past them. */
  optionsEnd?: number;
}

interface FormSection {
  title: string;
  blocks: SectionBlock[];
}

export function parseHtmlForm(html: string): ParsedHtmlForm {
  const rootDom = parseDom(html);
  const formRoot = findFirst(rootDom, "form") ?? rootDom;

  // Map label[for=id] -> first matching label for any control id in this form.
  const controlIds = new Set<string>();
  for (const el of findAll(formRoot, isControl)) {
    const id = el.attrs.get("id");
    if (id) controlIds.add(id);
  }
  const labelsByFor = new Map<string, ElementNode>();
  for (const el of findAll(formRoot, (n) => n.tag === "label")) {
    const target = el.attrs.get("for");
    if (target && controlIds.has(target) && !labelsByFor.has(target)) labelsByFor.set(target, el);
  }

  const sections: FormSection[] = [];
  let section: FormSection = { title: "", blocks: [] };
  sections.push(section);
  const fields: HtmlFormField[] = [];
  const hidden: Array<[string, string]> = [];
  const groups = new Map<string, { field: HtmlFormChoiceField; section: FormSection; block: SectionBlock }>();
  let textBuf = "";
  let fieldsetDepth = 0;

  const flushText = () => {
    const text = normalizeParagraph(textBuf);
    textBuf = "";
    if (text) section.blocks.push({ kind: "text", text });
  };

  const pushOtherBlock = (text?: string) => {
    flushText();
    section.blocks.push(text ? { kind: "other", text } : { kind: "other" });
  };

  const startSection = (title: string) => {
    if (section.blocks.length === 0 && section.title === "") {
      section.title = title;
      return;
    }
    section = { title, blocks: [] };
    sections.push(section);
  };

  const pushField = (field: HtmlFormField): SectionBlock => {
    const block: SectionBlock = { kind: "field", field };
    fields.push(field);
    section.blocks.push(block);
    return block;
  };

  const fallbackLabelFromName = (name: string) => (name ? name.replace(/[_-]+/g, " ") : "");

  const implicitLabelFor = (el: ElementNode): string => {
    const id = el.attrs.get("id");
    const forLabel = id ? labelsByFor.get(id) : undefined;
    if (forLabel) return extractLabelText(forLabel);
    const aria = el.attrs.get("aria-label") ?? el.attrs.get("title");
    return aria ? normalizeParagraph(aria) : "";
  };

  const addControl = (el: ElementNode, explicitLabel?: string) => {
    flushText();
    const label = explicitLabel && explicitLabel.length > 0 ? explicitLabel : implicitLabelFor(el);
    const name = el.attrs.get("name") ?? "";
    const required = el.attrs.has("required");

    if (el.tag === "select") {
      const multi = el.attrs.has("multiple");
      const options: HtmlFormOption[] = findAll(el, (n) => n.tag === "option").map((opt) => {
        const text = collapseWs(textContentOf(opt));
        return {
          value: opt.attrs.get("value") ?? text,
          label: text,
          checked: opt.attrs.has("selected"),
          disabled: opt.attrs.has("disabled"),
        };
      });
      if (!multi && !options.some((o) => o.checked)) {
        const firstEnabled = options.find((o) => !o.disabled);
        if (firstEnabled) firstEnabled.checked = true;
      }
      pushField({
        kind: "choice",
        name,
        multi,
        select: true,
        other: false,
        label,
        options,
        required,
        question: "",
      });
      return;
    }

    if (el.tag === "textarea") {
      pushField({
        kind: "text",
        name,
        type: "textarea",
        multiline: true,
        label: label || fallbackLabelFromName(name),
        value: textContentOf(el).replace(/^\r?\n/, ""),
        placeholder: el.attrs.get("placeholder") ?? "",
        required,
        minLength: numAttr(el, "minlength"),
        maxLength: numAttr(el, "maxlength"),
        question: "",
      });
      return;
    }

    const type = (el.attrs.get("type") ?? "text").toLowerCase();
    if (IGNORED_INPUT_TYPES[type]) return;
    const rawValue = el.attrs.get("value");
    if (type === "hidden") {
      if (name) hidden.push([name, rawValue ?? ""]);
      return;
    }

    if (type === "radio" || type === "checkbox") {
      const option: HtmlFormOption = {
        value: rawValue ?? "on",
        label: label || rawValue || name,
        checked: el.attrs.has("checked"),
        disabled: el.attrs.has("disabled"),
      };
      const key = `${type}\0${name}`;
      const existing = groups.get(key);
      if (existing) {
        existing.field.options.push(option);
        existing.field.required ||= required;
        if (existing.section === section && section.blocks[section.blocks.length - 1] !== existing.block) {
          existing.block.optionsEnd = section.blocks.length;
        }
        return;
      }
      const field: HtmlFormChoiceField = {
        kind: "choice",
        name,
        multi: type === "checkbox",
        select: false,
        other: false,
        label: "",
        options: [option],
        required,
        question: "",
      };
      groups.set(key, { field, section, block: pushField(field) });
      return;
    }

    pushField({
      kind: "text",
      name,
      type,
      multiline: false,
      label: label || fallbackLabelFromName(name),
      value: rawValue ?? "",
      placeholder: el.attrs.get("placeholder") ?? "",
      required,
      min: numAttr(el, "min"),
      max: numAttr(el, "max"),
      minLength: numAttr(el, "minlength"),
      maxLength: numAttr(el, "maxlength"),
      pattern: el.attrs.get("pattern"),
      question: "",
    });
  };

  const walkChildren = (el: ElementNode) => {
    for (const child of el.children) walkNode(child);
  };

  const walkTable = (table: ElementNode) => {
    if (findAll(table, isControl).length === 0) {
      const lines: string[] = [];
      for (const row of findAll(table, (n) => n.tag === "tr")) {
        let owner = row.parent;
        while (owner && owner.tag !== "table") owner = owner.parent;
        if (owner !== table) continue;
        const cells = row.children.filter((c): c is ElementNode => c.kind === "element" && (c.tag === "td" || c.tag === "th"));
        if (cells.length > 0) lines.push(cells.map(extractLabelText).join(" | "));
      }
      pushOtherBlock(lines.join("\n"));
      return;
    }
    flushText();
    // Walk rows mirroring OMP's table-with-controls handling.
    const rows = findAll(table, (n) => n.tag === "tr");
    let headers: string[] = [];
    for (const row of rows) {
      const cells = row.children.filter((c): c is ElementNode => c.kind === "element" && (c.tag === "td" || c.tag === "th"));
      if (cells.length > 0 && cells.every((c) => c.tag === "th") && findAll(row, isControl).length === 0) {
        headers = cells.map(extractLabelText);
        continue;
      }
      const textParts: string[] = [];
      for (const cell of cells) {
        if (findAll(cell, isControl).length > 0) continue;
        const txt = extractLabelText(cell);
        if (txt) textParts.push(txt);
      }
      if (textParts.length > 0) section.blocks.push({ kind: "text", text: textParts.join(" \u00b7 ") });
      cells.forEach((cell, idx) => {
        for (const ctrl of findAll(cell, isControl)) {
          let labelEl: ElementNode | null = ctrl.parent;
          while (labelEl && labelEl !== cell && labelEl.tag !== "label") labelEl = labelEl.parent;
          const lbl = labelEl && labelEl.tag === "label" ? extractLabelText(labelEl) : extractLabelText(cell);
          addControl(ctrl, lbl || headers[idx] || "");
        }
      });
    }
  };

  const walkNode = (node: DomNode) => {
    if (node.kind === "text") {
      textBuf += node.data;
      return;
    }
    const tag = node.tag;
    if (IGNORED_TAGS[tag]) return;
    switch (tag) {
      case "br":
        textBuf += "\n";
        return;
      case "pre":
        pushOtherBlock(textContentOf(node).replace(/^\r?\n/, "").trimEnd());
        return;
      case "hr":
      case "img":
      case "svg":
        pushOtherBlock();
        return;
      case "input":
      case "select":
      case "textarea":
        addControl(node);
        return;
      case "label": {
        const target = node.attrs.get("for");
        if (target && labelsByFor.get(target) === node) return;
        const controls = findAll(node, isControl);
        if (controls.length === 0) {
          walkChildren(node);
          return;
        }
        flushText();
        const lbl = extractLabelText(node);
        for (const ctrl of controls) addControl(ctrl, lbl);
        return;
      }
      case "fieldset": {
        flushText();
        const legend = node.children.find((c): c is ElementNode => c.kind === "element" && c.tag === "legend");
        if (fieldsetDepth > 0) {
          if (legend) walkNode(legend);
        } else {
          startSection(legend ? extractLabelText(legend) : "");
        }
        fieldsetDepth++;
        for (const child of node.children) {
          if (child !== legend) walkNode(child);
        }
        flushText();
        fieldsetDepth--;
        if (fieldsetDepth === 0) startSection("");
        return;
      }
      case "legend":
        flushText();
        walkChildren(node);
        flushText();
        return;
      case "ul":
      case "ol":
        flushText();
        if (findAll(node, isControl).length > 0) {
          walkChildren(node);
          flushText();
        } else {
          const items = node.children
            .filter((c): c is ElementNode => c.kind === "element" && c.tag === "li")
            .map(extractLabelText)
            .filter((item) => item !== "");
          pushOtherBlock(items.map((item, index) => `${tag === "ol" ? `${index + 1}.` : "-"} ${item}`).join("\n"));
        }
        return;
      case "table":
        walkTable(node);
        return;
    }
    if (HEADING_TAGS[tag] || BLOCK_TAGS[tag]) {
      flushText();
      walkChildren(node);
      flushText();
      return;
    }
    walkChildren(node);
  };

  walkChildren(formRoot);
  flushText();

  // Compute `other` on choice fields (matches OMP parse.ts: `!select && options.length >= 2 && !hasOtherOption`).
  for (const field of fields) {
    if (field.kind !== "choice" || field.select || field.options.length < 2) continue;
    field.other = !field.options.some((opt) => /^\s*other\b/i.test(opt.label));
  }

  // Compute per-field question & optional header (matches OMP `Op(f)`).
  for (const sec of sections) {
    const secTitle = collapseWs(sec.title);
    let prevText = "";
    for (const block of sec.blocks) {
      if (block.kind === "field" && block.field) {
        const f = block.field;
        const singleOpt = f.kind === "choice" && f.options.length === 1 ? f.options[0]!.label : "";
        const question = collapseWs(f.label || prevText || secTitle || singleOpt || f.name);
        f.question = question;
        if (secTitle && secTitle !== question) f.header = secTitle;
        prevText = "";
        continue;
      }
      prevText = block.kind === "text" && block.text ? block.text : "";
    }
  }

  // Per-field context (matches OMP 19.2 data.ts `fieldContexts`; ADR-002): section titles and context blocks since
  // the previous named field, text between a group's own options (unless another named field sits among them) and,
  // for the last named field, the text after it. Text that already is the field's question is left out; so is its
  // header, which the phone shows separately.
  const contextParts = new Map<HtmlFormField, string[]>();
  let pending: string[] = [];
  let lastParts: string[] | undefined;
  for (const sec of sections) {
    const title = sec.title.trim();
    if (title) pending.push(title);
    let owner: string[] | undefined;
    let ownerEnd = 0;
    for (const [index, block] of sec.blocks.entries()) {
      if (block.kind === "field" && block.field) {
        const f = block.field;
        if (!f.name) continue;
        const own = pending.filter((part) => {
          const line = collapseWs(part);
          return line !== f.question && line !== f.header;
        });
        contextParts.set(f, own);
        pending = [];
        lastParts = own;
        owner = own;
        const end = block.optionsEnd ?? 0;
        const intervening = sec.blocks.some((later, at) => at > index && at < end && later.kind === "field" && later.field?.name);
        ownerEnd = intervening ? 0 : end;
        continue;
      }
      if (!block.text?.trim()) continue;
      if (owner && index < ownerEnd) owner.push(block.text);
      else pending.push(block.text);
    }
  }
  lastParts?.push(...pending);
  for (const [field, parts] of contextParts) {
    if (parts.length > 0) field.context = parts.join("\n\n");
  }

  return { fields, hidden };
}

// ---------------------------------------------------------------------------------------------------------------
// OMP 19.0 AskTool argument extraction & data/result formatting (ask.ts `gj`/`te` + html-form/data.ts).

function isObj(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Converts legacy 18.x `{ questions: [...] }` to `<form>` HTML identically to OMP 19.0 `te(u)`. */
export function legacyQuestionsToHtml(questions: readonly unknown[]): string | undefined {
  const parts: string[] = [];
  for (const [index, entry] of questions.entries()) {
    if (!isObj(entry) || typeof entry.question !== "string") return undefined;
    const id = escapeHtml(typeof entry.id === "string" && entry.id ? entry.id : `q${index + 1}`);
    const inputType = entry.multi === true ? "checkbox" : "radio";
    const options = Array.isArray(entry.options) ? entry.options : [];
    const controls: string[] = [];
    for (const [optIndex, opt] of options.entries()) {
      const label = isObj(opt) ? opt.label : opt;
      if (typeof label !== "string") return undefined;
      const desc = isObj(opt) && typeof opt.description === "string" ? ` \u2014 ${escapeHtml(opt.description)}` : "";
      const checked = entry.recommended === optIndex ? " checked" : "";
      controls.push(
        `<label><input type="${inputType}" name="${id}" value="${escapeHtml(label)}"${checked}> ${escapeHtml(label)}${desc}</label>`,
      );
    }
    const body = controls.length > 0 ? controls.join("") : `<textarea name="${id}"></textarea>`;
    parts.push(`<fieldset><legend>${escapeHtml(entry.question)}</legend>${body}</fieldset>`);
  }
  return `<form>${parts.join("")}</form>`;
}

/** Extracts `<form>` HTML from OMP 19.0 ask params (string, `{ html }`, or legacy `{ questions }`), matching `gj(t)`. */
export function extractAskHtml(params: unknown): string | undefined {
  if (typeof params === "string") return params;
  if (!isObj(params)) return undefined;
  if (typeof params.html === "string") return params.html;
  if (Array.isArray(params.questions) && params.questions.length > 0) return legacyQuestionsToHtml(params.questions);
  return undefined;
}

/** True when a choice field serializes as a JSON array (matches OMP `isArrayChoice` / `NCe`). */
export function isArrayChoice(field: HtmlFormChoiceField): boolean {
  return field.multi && field.options.length > 1;
}

/** Serializes checked option indices + optional custom "Other" text (matches OMP `choiceValue` / `ab`). */
export function choiceValue(
  field: HtmlFormChoiceField,
  checked: ReadonlySet<number>,
  other?: string,
): string | string[] | undefined {
  const otherText = field.other ? other?.trim() : undefined;
  const picked = field.options.flatMap((opt, idx) => (checked.has(idx) && !opt.disabled ? [opt.value] : []));
  if (isArrayChoice(field)) return otherText ? [...picked, otherText] : picked;
  return otherText || picked[0];
}

/** Coerces a text input value for JSON serialization (matches OMP `textValue` / `cv`). */
export function textValue(field: HtmlFormTextField, raw: string): string | number {
  if ((field.type === "number" || field.type === "range") && raw.trim() !== "") {
    const num = Number(raw);
    if (Number.isFinite(num)) return num;
  }
  return raw;
}

function compilePattern(pattern: string): RegExp | undefined {
  try {
    return new RegExp(`^(?:${pattern})$`, "v");
  } catch {
    try {
      return new RegExp(`^(?:${pattern})$`, "u");
    } catch {
      return undefined;
    }
  }
}

/** Validates a field's submitted value (matches OMP `fieldError` / `eR`). */
export function fieldError(field: HtmlFormField, value: unknown): string | undefined {
  if (field.kind === "choice") {
    const empty = value === undefined || (Array.isArray(value) && value.length === 0);
    if (!field.required || !empty) return undefined;
    return isArrayChoice(field) ? "Select at least one" : "Required";
  }
  const str = value === undefined ? "" : String(value);
  if (str.trim() === "") return field.required ? "Required" : undefined;
  if (field.type === "number" || field.type === "range") {
    const num = Number(str);
    if (!Number.isFinite(num)) return "Enter a number";
    if (field.min !== undefined && num < field.min) return `Must be at least ${field.min}`;
    if (field.max !== undefined && num > field.max) return `Must be at most ${field.max}`;
  }
  if (field.minLength !== undefined && str.length < field.minLength) return `Needs at least ${field.minLength} characters`;
  if (field.maxLength !== undefined && str.length > field.maxLength) return `At most ${field.maxLength} characters`;
  if (field.type === "email" && !/^[^\s@]+@[^\s@]+$/.test(str)) return "Enter an email address";
  if (field.type === "url" && !URL.canParse(str)) return "Enter a full URL";
  if (field.pattern && compilePattern(field.pattern)?.test(str) === false) {
    return `Must match ${field.pattern.length > 40 ? `${field.pattern.slice(0, 39)}\u2026` : field.pattern}`;
  }
  return undefined;
}

/** Initial form data from hidden inputs and preselected/default values (matches OMP `defaultFormData` / `rF`). */
export function defaultFormData(form: ParsedHtmlForm): Record<string, string | number | string[]> {
  const data: Record<string, string | number | string[]> = {};
  for (const [name, value] of form.hidden) data[name] = value;
  for (const field of form.fields) {
    if (!field.name) continue;
    const val =
      field.kind === "text"
        ? textValue(field, field.value)
        : choiceValue(field, new Set(field.options.flatMap((opt, idx) => (opt.checked ? [idx] : []))));
    if (val !== undefined) data[field.name] = val;
  }
  return data;
}

/** Renders one field's submitted value for TUI/summary display (matches OMP `HVe`). */
export function formatFormAnswerValue(field: HtmlFormField, value: unknown): string {
  if (value === undefined) return "";
  if (field.kind === "text") return String(value);
  const labelFor = (val: string): string => {
    const opt = field.options.find((o) => o.value === val);
    if (opt) return collapseWs(opt.label) || val;
    return field.other ? `${HTML_FORM_OTHER_LABEL}: ${val}` : val;
  };
  return Array.isArray(value) ? value.map((v) => labelFor(String(v))).join(", ") : labelFor(String(value));
}

/** Builds `details.answers` from a parsed form and its submitted data (matches OMP `formAnswers` / `kAt`). */
export function formAnswers(form: ParsedHtmlForm, data: Record<string, unknown>): HtmlFormAnswerSummary[] {
  const out: HtmlFormAnswerSummary[] = [];
  for (const field of form.fields) {
    if (!field.name) continue;
    out.push({
      name: field.name,
      question: field.question || field.name,
      answer: formatFormAnswerValue(field, data[field.name]),
    });
  }
  return out;
}

/** Model-visible text matching OMP 19.0's `ask-result.md` template. */
export function formatFormResultText(data: Record<string, unknown>, notes?: readonly HtmlFormOptionNote[]): string {
  const json = JSON.stringify(data, null, 2);
  if (!notes || notes.length === 0) return `User answers:\n${json}`;
  const noteLines = notes.map(
    (note) =>
      `- ${note.question}: ${note.option} [${note.name}=${JSON.stringify(note.value)}] \u2014 ${note.text.replace(/\s+/g, " ").trim()}`,
  );
  return `User answers:\n${json}\nOption notes:\n${noteLines.join("\n")}`;
}

/**
 * Projects a parsed OMP 19.0 HTML form into the phone's `PendingQuestion[]` wire shape so both the companion
 * projector and the bridge's `ask` override agree on every question id, option label, and default.
 */
export function htmlFormToPendingQuestions(form: ParsedHtmlForm): PendingQuestion[] {
  const seen = new Set<string>();
  const questions: PendingQuestion[] = [];
  for (const field of form.fields) {
    if (!field.name || seen.has(field.name)) continue;
    seen.add(field.name);
    if (field.kind === "text") {
      questions.push({
        id: field.name,
        question: field.question || field.name,
        ...(field.header ? { header: field.header } : {}),
        ...(field.context ? { context: field.context } : {}),
        options: [],
        allowCustom: true,
      });
      continue;
    }
    const enabled = field.options.filter((opt) => !opt.disabled);
    const options = enabled.map((opt) => collapseWs(opt.label) || opt.value);
    const recommended = !field.multi ? enabled.findIndex((opt) => opt.checked) : -1;
    questions.push({
      id: field.name,
      question: field.question || field.name,
      ...(field.header ? { header: field.header } : {}),
      ...(field.context ? { context: field.context } : {}),
      options,
      ...(field.multi ? { multi: true } : {}),
      ...(recommended >= 0 ? { recommended } : {}),
      allowCustom: field.other,
    });
  }
  return questions;
}
