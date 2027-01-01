import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

// Bundled, not fetched from a font CDN: the cluster may have no internet access.
import '@fontsource-variable/bricolage-grotesque';
import '@fontsource-variable/hanken-grotesk';

import { App } from './App';
import { LiveProvider } from './api/live';
import './styles.css';
import './overview.css';

const container = document.getElementById('root');
if (!container) {
  throw new Error('Root element #root is missing from index.html');
}

createRoot(container).render(
  <StrictMode>
    {/* One WebSocket for the whole app, provided above the router. */}
    <LiveProvider>
      <App />
    </LiveProvider>
  </StrictMode>,
);
