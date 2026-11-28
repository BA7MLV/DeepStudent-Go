import { create } from 'zustand';
import { accountLifecycle } from '../client/account-lifecycle';

interface FolderHistory {
  entries: (string | null)[];
  index: number;
}

interface LibraryNavigation {
  folderHistory: FolderHistory;
  setFolderHistory: (update: (history: FolderHistory) => FolderHistory) => void;
}

/** Keep folder history across route changes, but never across accounts or a reload. */
export const useLibraryNavigation = create<LibraryNavigation>()((set) => ({
  folderHistory: { entries: [null], index: 0 },
  setFolderHistory: (update) => set((state) => ({ folderHistory: update(state.folderHistory) })),
}));

const stop = accountLifecycle.onDisposed(() => useLibraryNavigation.setState({ folderHistory: { entries: [null], index: 0 } }));
import.meta.hot?.dispose(stop);
