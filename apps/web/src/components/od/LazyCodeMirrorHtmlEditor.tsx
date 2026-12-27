'use client';

import React, { useEffect, useRef } from 'react';
import {
  Compartment,
  EditorState,
  StateEffect,
  StateField,
} from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from '@codemirror/commands';
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
} from '@codemirror/language';
import { html } from '@codemirror/lang-html';
import { openSearchPanel, search, searchKeymap } from '@codemirror/search';
import { oneDark } from '@codemirror/theme-one-dark';
import {
  computeMinimalTextChange,
  locateOdIdInHtmlSource,
  resolveEnclosingOdIdAtOffset,
} from '@hidesign/open-design-kit/edit-mode';

export interface CodeMirrorFocusOdRequest {
  odId: string;
  seq: number;
}

export interface LazyCodeMirrorHtmlEditorProps {
  value: string;
  readOnly?: boolean;
  onChange: (nextValue: string) => void;
  onSaveShortcut?: () => void;
  focusOdRequest?: CodeMirrorFocusOdRequest | null;
  openSearchSeq?: number;
  onCursorElementChange?: (
    hit: { odId: string; tagName: string; line: number } | null
  ) => void;
}

const setCanvasHighlightEffect = StateEffect.define<{ from: number; to: number } | null>();

const canvasHighlightMark = Decoration.mark({
  attributes: {
    class: 'cm-hd-canvas-target',
    style:
      'background-color: rgba(245, 158, 11, 0.24); outline: 1px solid rgba(251, 191, 36, 0.65); border-radius: 2px;',
  },
});

const canvasHighlightField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none;
  },
  update(deco, tr) {
    let next = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setCanvasHighlightEffect)) {
        if (!e.value || e.value.to <= e.value.from) {
          next = Decoration.none;
        } else {
          const safeFrom = Math.max(0, Math.min(tr.state.doc.length, e.value.from));
          const safeTo = Math.max(safeFrom, Math.min(tr.state.doc.length, e.value.to));
          next =
            safeTo > safeFrom
              ? Decoration.set([canvasHighlightMark.range(safeFrom, safeTo)])
              : Decoration.none;
        }
      }
    }
    return next;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const studioCodeTheme = EditorView.theme(
  {
    '&': {
      height: '100%',
      fontSize: '12px',
      backgroundColor: '#171717',
    },
    '.cm-scroller': {
      overflow: 'auto',
      fontFamily:
        'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
      lineHeight: '1.6',
    },
    '.cm-gutters': {
      backgroundColor: '#171717',
      borderRight: '1px solid rgba(255, 255, 255, 0.07)',
      color: '#71717a',
    },
    '.cm-activeLineGutter': {
      backgroundColor: 'rgba(255, 255, 255, 0.05)',
      color: '#e4e4e7',
    },
    '.cm-panels': {
      backgroundColor: '#202020',
      color: '#e4e4e7',
      borderBottom: '1px solid rgba(255, 255, 255, 0.1)',
    },
    '.cm-searchMatch': {
      backgroundColor: 'rgba(250, 204, 21, 0.25)',
    },
    '.cm-searchMatch.cm-searchMatch-selected': {
      backgroundColor: 'rgba(250, 204, 21, 0.5)',
    },
  },
  { dark: true }
);

export const LazyCodeMirrorHtmlEditor: React.FC<LazyCodeMirrorHtmlEditorProps> = ({
  value,
  readOnly = false,
  onChange,
  onSaveShortcut,
  focusOdRequest,
  openSearchSeq = 0,
  onCursorElementChange,
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const readOnlyCompartmentRef = useRef(new Compartment());
  const suppressExternalSyncRef = useRef(false);
  const suppressCursorReportRef = useRef(false);
  const lastReportedOdIdRef = useRef<string | null>(null);

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSaveRef = useRef(onSaveShortcut);
  onSaveRef.current = onSaveShortcut;
  const onCursorChangeRef = useRef(onCursorElementChange);
  onCursorChangeRef.current = onCursorElementChange;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const roComp = readOnlyCompartmentRef.current;
    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        history(),
        foldGutter(),
        bracketMatching(),
        search({ top: true }),
        html(),
        oneDark,
        studioCodeTheme,
        canvasHighlightField,
        roComp.of([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
        keymap.of([
          {
            key: 'Mod-s',
            run: () => {
              onSaveRef.current?.();
              return true;
            },
          },
          indentWithTab,
          ...searchKeymap,
          ...foldKeymap,
          ...historyKeymap,
          ...defaultKeymap,
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !suppressExternalSyncRef.current) {
            onChangeRef.current(update.state.doc.toString());
          }
          if (
            (update.selectionSet || update.docChanged) &&
            !suppressCursorReportRef.current &&
            onCursorChangeRef.current
          ) {
            const head = update.state.selection.main.head;
            const docText = update.state.doc.toString();
            const hit = resolveEnclosingOdIdAtOffset(docText, head);
            const nextId = hit?.odId || null;
            if (nextId !== lastReportedOdIdRef.current) {
              lastReportedOdIdRef.current = nextId;
              onCursorChangeRef.current(
                hit ? { odId: hit.odId, tagName: hit.tagName, line: hit.line } : null
              );
            }
          }
        }),
      ],
    });

    const view = new EditorView({
      state,
      parent: host,
    });
    viewRef.current = view;

    return () => {
      viewRef.current = null;
      view.destroy();
    };
    // Initial mount only; value & readOnly updates are applied incrementally below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Sync external `value` updates via minimal prefix/suffix range delta to preserve cursor, folds & scroll
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const currentText = view.state.doc.toString();
    const change = computeMinimalTextChange(currentText, value);
    if (!change) return;
    suppressExternalSyncRef.current = true;
    try {
      view.dispatch({
        changes: change,
      });
    } finally {
      suppressExternalSyncRef.current = false;
    }
  }, [value]);

  // Sync `readOnly` compartment dynamically
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: readOnlyCompartmentRef.current.reconfigure([
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
      ]),
    });
  }, [readOnly]);

  // Open Search & Replace bar when toolbar Search button is clicked
  useEffect(() => {
    if (!openSearchSeq) return;
    const view = viewRef.current;
    if (!view) return;
    openSearchPanel(view);
  }, [openSearchSeq]);

  // Canvas -> Code bidirectional `data-od-id` jump & highlight
  useEffect(() => {
    if (!focusOdRequest?.odId) return;
    const view = viewRef.current;
    if (!view) return;
    const docText = view.state.doc.toString();
    const loc = locateOdIdInHtmlSource(docText, focusOdRequest.odId);
    if (!loc) return;

    suppressCursorReportRef.current = true;
    lastReportedOdIdRef.current = focusOdRequest.odId;
    try {
      view.dispatch({
        selection: { anchor: loc.from, head: loc.to },
        effects: [
          setCanvasHighlightEffect.of({ from: loc.from, to: loc.to }),
          EditorView.scrollIntoView(loc.from, { y: 'center' }),
        ],
      });
    } finally {
      suppressCursorReportRef.current = false;
    }
  }, [focusOdRequest]);

  return (
    <div
      ref={hostRef}
      data-i18n-raw="true"
      data-codemirror-editor="true"
      data-code-editor-readonly={readOnly ? 'true' : undefined}
      className="min-h-0 flex-1 overflow-hidden bg-[#171717]"
    />
  );
};

export default LazyCodeMirrorHtmlEditor;
