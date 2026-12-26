import { create } from 'zustand';
import type { BulkOutcome } from '@ts6/common';
import type { BulkUndoRef } from '@/api/bulk-undo.api';

/** What the dialogs in the layout show: the result of the last bulk action that did not fully go through, or the one to take back. */
interface BulkResultStore {
  title: string;
  outcomes: BulkOutcome[] | null;
  /** Takes the shown action back, if that is possible. */
  undo?: BulkUndoRef;
  /** The bulk action BulkUndoDialog asks about. */
  undoing: BulkUndoRef | null;
  show: (title: string, outcomes: BulkOutcome[], undo?: BulkUndoRef) => void;
  close: () => void;
  startUndo: (undoing: BulkUndoRef) => void;
  endUndo: () => void;
}

export const useBulkResultStore = create<BulkResultStore>((set) => ({
  title: '',
  outcomes: null,
  undoing: null,
  show: (title, outcomes, undo) => set({ title, outcomes, undo }),
  close: () => set({ outcomes: null }),
  startUndo: (undoing) => set({ undoing, outcomes: null }),
  endUndo: () => set({ undoing: null }),
}));
