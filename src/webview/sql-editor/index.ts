import { EditorView, keymap } from '@codemirror/view';
import { Compartment, Transaction, type EditorState } from '@codemirror/state';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { sql, PostgreSQL, SQLite, MySQL, MSSQL, StandardSQL } from '@codemirror/lang-sql';
import { acceptCompletion, autocompletion, completionKeymap } from '@codemirror/autocomplete';
import { linter, type Diagnostic } from '@codemirror/lint';
import { syntaxHighlighting, HighlightStyle, syntaxTree } from '@codemirror/language';
import type { SyntaxNode } from '@lezer/common';
import { tags } from '@lezer/highlight';

const dialectMap: Record<string, typeof PostgreSQL> = {
  postgresql: PostgreSQL,
  sqlite: SQLite,
  mysql: MySQL,
  mssql: MSSQL,
  clickhouse: StandardSQL,
};

const vsCodeHighlight = HighlightStyle.define([
  { tag: tags.keyword, color: 'var(--vscode-debugTokenExpression-name, #569cd6)', fontWeight: '600' },
  { tag: tags.string, color: 'var(--vscode-debugTokenExpression-string, #ce9178)' },
  { tag: tags.number, color: 'var(--vscode-debugTokenExpression-number, #b5cea8)' },
  { tag: tags.bool, color: 'var(--vscode-debugTokenExpression-boolean, #569cd6)' },
  { tag: tags.null, color: 'var(--vscode-descriptionForeground)' },
  { tag: tags.operator, color: 'var(--vscode-descriptionForeground)' },
  { tag: tags.lineComment, color: 'var(--vscode-descriptionForeground)', fontStyle: 'italic' },
  { tag: tags.blockComment, color: 'var(--vscode-descriptionForeground)', fontStyle: 'italic' },
  { tag: tags.typeName, color: 'var(--vscode-debugTokenExpression-value, #4ec9b0)' },
  { tag: tags.name, color: 'var(--vscode-debugTokenExpression-value, #9cdcfe)' },
  { tag: tags.special(tags.name), color: 'var(--vscode-debugTokenExpression-value, #9cdcfe)' },
  { tag: tags.punctuation, color: 'var(--vscode-descriptionForeground)' },
]);

const vsCodeTheme = EditorView.theme({
  '&': {
    backgroundColor: 'var(--vscode-input-background)',
    color: 'var(--vscode-input-foreground)',
    fontSize: '12px',
    lineHeight: '1.4',
    fontFamily: 'var(--vscode-editor-font-family, Menlo, Monaco, "Courier New", monospace)',
    borderRadius: '2px',
    border: '1px solid var(--vscode-input-border, var(--vscode-panel-border))',
  },
  '&.cm-focused': {
    outline: 'none',
    borderColor: 'var(--vscode-focusBorder)',
  },
  '.cm-content': {
    caretColor: 'var(--vscode-editorCursor-foreground)',
    padding: '4px 8px',
    fontFamily: 'inherit',
  },
  '.cm-line': {
    padding: '0',
  },
  '.cm-selectionBackground': {
    backgroundColor: 'var(--vscode-editor-selectionBackground, rgba(38, 79, 120, 0.5)) !important',
  },
  '&.cm-focused .cm-selectionBackground': {
    backgroundColor: 'var(--vscode-editor-selectionBackground, rgba(38, 79, 120, 0.5)) !important',
  },
  '.cm-cursor': {
    borderLeftColor: 'var(--vscode-editorCursor-foreground)',
  },
  '.cm-tooltip': {
    backgroundColor: 'var(--vscode-editorSuggestWidget-background, var(--vscode-editor-background))',
    color: 'var(--vscode-editorSuggestWidget-foreground, var(--vscode-editor-foreground))',
    border: '1px solid var(--vscode-editorSuggestWidget-border, var(--vscode-panel-border))',
    borderRadius: '3px',
    boxShadow: '0 2px 8px rgba(0, 0, 0, 0.3)',
  },
  '.cm-tooltip-autocomplete ul li': {
    padding: '2px 8px',
    fontSize: '12px',
    lineHeight: '1.5',
  },
  '.cm-tooltip-autocomplete ul li[aria-selected]': {
    backgroundColor: 'var(--vscode-editorSuggestWidget-selectedBackground, var(--vscode-list-activeSelectionBackground))',
    color: 'var(--vscode-editorSuggestWidget-selectedForeground, var(--vscode-list-activeSelectionForeground))',
  },
  '.cm-completionIcon': {
    opacity: '0.6',
    width: '1em',
    marginRight: '4px',
  },
  '.cm-diagnostic': {
    padding: '2px 4px',
    marginLeft: '-4px',
  },
  '.cm-diagnostic-error': {
    borderLeft: '3px solid var(--vscode-inputValidation-errorBorder, #f44)',
    backgroundColor: 'var(--vscode-inputValidation-errorBackground, rgba(255, 0, 0, 0.1))',
  },
  '.cm-diagnostic-warning': {
    borderLeft: '3px solid var(--vscode-inputValidation-warningBorder, #cca700)',
    backgroundColor: 'var(--vscode-inputValidation-warningBackground, rgba(204, 167, 0, 0.1))',
  },
  '.cm-scroller': {
    overflow: 'auto',
    maxHeight: 'min(30vh, 240px)',
  },
});

// Restrict diagnostics to names the driver can resolve. Each SELECT has its own aliases.
export function schemaWarnings(state: EditorState, schema: Map<string, Set<string>>): Diagnostic[] {
  const warnings: Diagnostic[] = [];
  const text = (node: SyntaxNode) => state.sliceDoc(node.from, node.to);
  const identifier = (node: SyntaxNode | null) => {
    if (node?.name === 'Identifier') return text(node);
    if (node?.name === 'QuotedIdentifier') return text(node).slice(1, -1).replace(/""/g, '"');
    return undefined;
  };
  const warn = (node: SyntaxNode, message: string) =>
    warnings.push({ from: node.from, to: node.to, severity: 'warning', message });

  function check(query: SyntaxNode, inherited: Set<string>) {
    const aliases = new Map<string, Set<string>>();
    const local = new Set(inherited);
    const columns: SyntaxNode[] = [];
    function checkColumns() {
      for (const column of columns) {
        const owner = identifier(column.firstChild);
        const last = column.lastChild;
        const name = identifier(last);
        if (!owner || !name || !last || column.firstChild?.nextSibling?.nextSibling?.from !== last.from) continue;
        const known = aliases.get(owner.toLowerCase());
        if (known?.size && !known.has(name.toLowerCase())) warn(last, 'Unknown column: ' + name);
      }
      columns.length = 0;
      aliases.clear();
    }
    for (let token: SyntaxNode | null = query.firstChild; token; token = token.nextSibling) {
      if (token.name === 'Parens') {
        if (/^\(\s*(select|with)\b/i.test(state.sliceDoc(token.from, token.from + 32))) check(token, local);
        continue;
      }
      if (token.name === 'CompositeIdentifier') columns.push(token);
      if (token.name !== 'Keyword') continue;
      if (/^(union|intersect|except)$/i.test(text(token))) checkColumns();
      if (/^as$/i.test(text(token)) && token.nextSibling?.name === 'Parens') {
        const before = token.prevSibling;
        const name = identifier(before?.name === 'Parens' ? before.prevSibling : before);
        if (name) local.add(name.toLowerCase());
      }
      if (!/^(from|join)$/i.test(text(token))) continue;
      const table: SyntaxNode | null = token.nextSibling;
      if (!table || table.nextSibling?.name === 'Parens') continue;
      const last = table.name === 'CompositeIdentifier' ? table.lastChild : table;
      const name = identifier(last);
      if (!name || !last) continue;
      token = table;
      const key = name.toLowerCase();
      if (local.has(key)) continue;
      const known = schema.get(key);
      if (!known) {
        warn(last, 'Unknown table: ' + name);
        continue;
      }
      const next = table.nextSibling;
      const alias = identifier(next && /^as$/i.test(text(next)) ? next.nextSibling : next);
      aliases.set(alias?.toLowerCase() ?? key, known);
    }
    checkColumns();
  }

  for (const statement of syntaxTree(state).topNode.getChildren('Statement')) check(statement, new Set());
  return warnings;
}

export function attach(
  input: HTMLTextAreaElement, dialect: string,
  host: { postMessage(message: unknown): void }, runQuery: () => void, initial: string,
) {
  const focused = input.ownerDocument.activeElement === input;
  const backward = input.selectionDirection === 'backward';
  const language = new Compartment();
  const mode = dialectMap[dialect] || StandardSQL;
  const run = () => { runQuery(); return true; };
  const view = new EditorView({
    // In the Diff panel the textarea is slotted into a collapsible. The editor
    // belongs to the document, not the slot's shadow root.
    root: input.ownerDocument,
    parent: input.parentElement!,
    doc: initial,
    extensions: [
      vsCodeTheme,
      syntaxHighlighting(vsCodeHighlight),
      history(),
      language.of(sql({ dialect: mode, upperCaseKeywords: true })),
      autocompletion({ defaultKeymap: false }),
      keymap.of([
        { key: 'Mod-Enter', run },
        { key: 'Tab', run: acceptCompletion },
        ...completionKeymap,
        ...(input.id === 'queryInput' ? [{ key: 'Enter', run }] : []),
        ...defaultKeymap,
        ...historyKeymap,
      ]),
      EditorView.lineWrapping,
      EditorView.updateListener.of(update => {
        if (!update.docChanged) return;
        const value = update.state.doc.toString();
        if (value === input.value) return;
        input.value = value;
        input.dispatchEvent(new Event('input'));
      }),
    ],
  });
  // Treat typing during the bundle download as one undoable edit.
  view.dispatch({
    changes: initial === input.value ? undefined : { from: 0, to: view.state.doc.length, insert: input.value },
    selection: focused ? {
      anchor: backward ? input.selectionEnd : input.selectionStart,
      head: backward ? input.selectionStart : input.selectionEnd,
    } : undefined,
  });
  const highlight = input.previousElementSibling as HTMLElement;
  highlight.style.display = input.style.display = 'none';

  function receive({ data }: MessageEvent) {
    if (data.type !== 'editorSchema' || data.id !== input.id) return;
    window.removeEventListener('message', receive);
    const names = new Map<string, Set<string>>();
    for (const [table, columns] of Object.entries(data.tables as Record<string, string[]>)) {
      names.set(table.toLowerCase(), new Set(columns.map(column => column.toLowerCase())));
    }
    if (!names.size) return;
    view.dispatch({
      effects: language.reconfigure([
        sql({ dialect: mode, schema: data.tables, upperCaseKeywords: true }),
        linter(editor => schemaWarnings(editor.state, names), { delay: 500 }),
      ]),
    });
  }
  view.contentDOM.addEventListener('focus', () => {
    window.addEventListener('message', receive);
    host.postMessage({ type: 'editorSchema', id: input.id });
  }, { once: true });

  if (focused) view.focus();

  return {
    sync() {
      if (input.value === view.state.doc.toString()) return;
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: input.value },
        annotations: Transaction.addToHistory.of(false),
      });
    },
  };
}
