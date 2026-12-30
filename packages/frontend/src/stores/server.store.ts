import { create } from 'zustand';
import { persist } from 'zustand/middleware';

interface ServerStore {
  selectedConfigId: number | null;
  selectedSid: number | null;
  /** The pages that can show all servers do so; the selection above stays and is what every other page uses (see useAllServers). */
  allServers: boolean;
  setAllServers: (allServers: boolean) => void;
  setServer: (configId: number, sid?: number) => void;
  setSid: (sid: number | null) => void;
  clearServer: () => void;
}

/** TeamSpeak's lists carry the id as text; 1 and "1" would be two servers to everything that compares or caches by it. */
const sidOf = (sid: number | null | undefined) => (sid == null ? null : Number(sid));

export const useServerStore = create<ServerStore>()(
  persist(
    (set) => ({
      selectedConfigId: null,
      selectedSid: null,
      allServers: false,
      setAllServers: (allServers) => set({ allServers }),
      setServer: (configId, sid) =>
        set({ selectedConfigId: configId, selectedSid: sidOf(sid) }),
      setSid: (sid) => set({ selectedSid: sidOf(sid) }),
      clearServer: () => set({ selectedConfigId: null, selectedSid: null }),
    }),
    { name: 'ts6-server', version: 1, migrate: (old: any) => ({ ...old, selectedSid: sidOf(old?.selectedSid) }) },
  ),
);
