import { QueryClient } from '@tanstack/react-query';
import { useAuthStore } from '../stores/auth.store';
import { useBulkResultStore } from '../stores/bulk-result.store';
import { onUserChange } from './user-change';

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
      staleTime: 30_000,
      // Without a network the browser would hold a request back forever, neither loading nor failed: let it
      // fail with a reason (the manager may also run on this very machine) and ask again on reconnect.
      networkMode: 'always',
      refetchOnReconnect: true,
    },
    mutations: { networkMode: 'always' },
  },
});

// What was fetched for the previous user (server lists, settings, ...) must not show up for the next
// one while it is still fresh. clear() also cancels the requests still under way (each removed query
// is destroyed, which cancels its fetch), so their answers no longer land in the cache.
// The same goes for an open bulk result or undo dialog.
onUserChange(useAuthStore.subscribe, () => {
  queryClient.clear();
  useBulkResultStore.setState({ outcomes: null, undoing: null });
});
