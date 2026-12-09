import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient } from '@tanstack/react-query';
import { PersistQueryClientProvider } from '@tanstack/react-query-persist-client';
import { App } from './App.tsx';
import {
  dcatPersister,
  PERSISTED_CACHE_MAX_AGE,
  PERSISTED_CACHE_VERSION,
  shouldPersistQuery,
} from './lib/queryPersistence.ts';
import '@xyflow/react/dist/style.css';
import './styles.css';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      // Hydrated queries are built before their observers apply query-specific
      // options, so the client default must outlive the persister's maxAge.
      gcTime: PERSISTED_CACHE_MAX_AGE,
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

const root = document.getElementById('root');
if (!root) throw new Error('Application root element is missing.');

createRoot(root).render(
  <StrictMode>
    <PersistQueryClientProvider
      client={queryClient}
      persistOptions={{
        persister: dcatPersister,
        maxAge: PERSISTED_CACHE_MAX_AGE,
        // The suffix records which behaviour the bundle was built with, so
        // scripts/ensure-local-web.mjs can prove a bundle is local-mode
        // (production + not hosted) rather than guessing from MODE alone.
        buster: `${import.meta.env.MODE}-${PERSISTED_CACHE_VERSION}-${__DCAT_BUILD_KIND__}`,
        dehydrateOptions: { shouldDehydrateQuery: shouldPersistQuery },
      }}
    >
      <App />
    </PersistQueryClientProvider>
  </StrictMode>,
);
