import { MutationCache, QueryClient } from '@tanstack/react-query';
import { useAuthStore } from '../stores/auth.store';
import { useBulkResultStore } from '../stores/bulk-result.store';
import { toastError } from './toast-error';
import { onUserChange } from './user-change';

/** Changes whose page was left, or built anew for another server, before the answer came: the page's own callbacks no longer run. */
const leftBehind = new WeakSet<object>();
const mutationCache = new MutationCache({
  // Without this a change that failed would look like one that worked.
  onError: (err, _variables, _result, mutation) => { if (leftBehind.has(mutation) && !mutation.options.onError) toastError(err); },
});
mutationCache.subscribe((event) => {
  if (event.type === 'observerRemoved' && event.mutation.state.status === 'pending' && !event.observer.hasListeners()) leftBehind.add(event.mutation);
});

export const queryClient = new QueryClient({
  mutationCache,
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
