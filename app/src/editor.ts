// Code panel: CodeMirror with Python highlighting, line marks for the error and the hovered feature.
import { basicSetup } from "codemirror";
import { python } from "@codemirror/lang-python";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { EditorState, StateEffect, StateField, type Range } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";

type Marks = { error: number | null; feature: [number, number] | null; agent: [number, number][] };

// Code colours from the theme's tokens (docs/10-visual-system.md), so light and dark both pass contrast.
const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.operatorKeyword, t.controlKeyword, t.definitionKeyword, t.moduleKeyword], color: "var(--code-keyword)" },
  { tag: [t.number, t.bool, t.null], color: "var(--code-number)" },
  { tag: [t.string, t.special(t.string)], color: "var(--code-string)" },
  { tag: t.comment, color: "var(--muted)", fontStyle: "italic" },
  { tag: [t.definition(t.variableName), t.function(t.definition(t.variableName))], color: "var(--accent-text)", fontWeight: "600" },
]);
const setMarks = StateEffect.define<Marks>();

const marksField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (!e.is(setMarks)) continue;
      const doc = tr.state.doc;
      const ranges: Range<Decoration>[] = [];
      for (const [a, b] of e.value.agent) {
        for (let l = a; l <= Math.min(b, doc.lines); l++) ranges.push(Decoration.line({ class: "cm-agent-line" }).range(doc.line(l).from));
      }
      if (e.value.feature) {
        const [a, b] = e.value.feature;
        for (let l = a; l <= Math.min(b, doc.lines); l++) ranges.push(Decoration.line({ class: "cm-feature-line" }).range(doc.line(l).from));
      }
      if (e.value.error && e.value.error <= doc.lines) ranges.push(Decoration.line({ class: "cm-error-line" }).range(doc.line(e.value.error).from));
      deco = Decoration.set(ranges, true);
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

export class Editor {
  view: EditorView;
  private marks: Marks = { error: null, feature: null, agent: [] };
  onChange: (text: string) => void = () => {};
  /** The number of lines, after every change (typed, or the file replaced). */
  onLines: (lines: number) => void = () => {};
  /** The line the cursor is on while the code has the focus (null when it loses it). */
  onCursor: (line: number | null) => void = () => {};

  constructor(el: HTMLElement) {
    this.view = new EditorView({ parent: el, state: this.fresh("") });
  }

  /** A new editor state for `doc`: its own typing history (undo in the code never reaches past it). */
  private fresh(doc: string, cursor = 0): EditorState {
    return EditorState.create({
      doc,
      selection: { anchor: Math.min(cursor, doc.length) },
      extensions: [
        basicSetup,
        python(),
        syntaxHighlighting(highlight),
        marksField,
        EditorView.updateListener.of((u) => {
          if (u.docChanged) this.onChange(u.state.doc.toString());
          if (u.docChanged) this.onLines(u.state.doc.lines);
          if (u.selectionSet || u.focusChanged || u.docChanged) this.onCursor(u.view.hasFocus ? u.state.doc.lineAt(u.state.selection.main.head).number : null);
        }),
      ],
    });
  }

  get text() { return this.view.state.doc.toString(); }

  /**
   * Replace the whole text (a file opened, a dialog's change, the agent, undo of the file) without firing onChange.
   * The code's own undo starts afresh: it undoes typing since, never this replacement or another file's text (which
   * it used to bring back, and the next save wrote into this file). The cursor and the scroll stay where they can.
   */
  setText(text: string) {
    if (typeof text !== "string") throw new TypeError(`The editor's text must be a string, not ${typeof text}`); // CodeMirror would hang
    if (text === this.text) return;
    const top = this.view.scrollDOM.scrollTop, focused = this.view.hasFocus;
    this.view.setState(this.fresh(text, this.view.state.selection.main.head));
    this.view.scrollDOM.scrollTop = top;
    if (focused) this.view.focus();
    this.apply(); // the marks were part of the old state
    this.onLines(this.view.state.doc.lines);
  }

  /** The lines of the features the agent changed (until the next change). */
  markAgent(ranges: [number, number][]) { this.marks = { ...this.marks, agent: ranges }; this.apply(); }
  markError(line: number | null) { this.marks = { ...this.marks, error: line }; this.apply(); }
  markFeature(range: [number, number] | null, scroll = false) {
    this.marks = { ...this.marks, feature: range };
    this.apply();
    if (range && scroll && range[0] <= this.view.state.doc.lines) {
      this.view.dispatch({ effects: EditorView.scrollIntoView(this.view.state.doc.line(range[0]).from, { y: "center" }) });
    }
  }

  private apply() { this.view.dispatch({ effects: setMarks.of(this.marks) }); }
}
