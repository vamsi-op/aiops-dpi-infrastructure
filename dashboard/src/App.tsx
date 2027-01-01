/**
 * Application shell: top bar, page header, and hash-based routing.
 *
 * Routing is hand-rolled on `location.hash` rather than pulling in a router. The app has
 * seven views and no nested layouts, so a router would be more configuration than code.
 * Using the hash means deep links work and the back button behaves, without any server
 * rewrite rules when the built assets are served statically.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';

import { api } from './api/client';
import { useApi } from './api/hooks';
import { useLive } from './api/live';
import { ServiceTile } from './components/ServiceTile';
import { TopBar } from './components/TopBar';
import { AnomaliesPage } from './pages/Anomalies';
import { AutomationPage } from './pages/Automation';
import { ChaosPage } from './pages/Chaos';
import { ForecastPage } from './pages/Forecast';
import { IncidentsPage } from './pages/Incidents';
import { OverviewPage } from './pages/Overview';
import { ServiceDetailPage } from './pages/ServiceDetail';
import type { PageId } from './components/TopBar';

interface Route {
  page: PageId;
  service?: string;
  incident?: string;
}

const PAGES: { id: PageId; title: string; subtitle: string }[] = [
  { id: 'overview', title: 'Platform overview', subtitle: 'Live health of every monitored DPI service' },
  { id: 'services', title: 'Services', subtitle: 'Per-service metrics, forecasts and history' },
  { id: 'anomalies', title: 'Anomaly detection', subtitle: 'Unusual behaviour, and the signals that gave it away' },
  { id: 'incidents', title: 'Incidents and root cause', subtitle: 'Correlated anomalies with a ranked explanation' },
  { id: 'forecast', title: 'Traffic forecasting', subtitle: 'Predicted load and pre-emptive scaling decisions' },
  { id: 'automation', title: 'Self-healing', subtitle: 'Playbooks, safety rails, and every action taken' },
  { id: 'chaos', title: 'Chaos engineering', subtitle: 'Deliberate failures and how fast the platform responded' },
];

function parseHash(): Route {
  const raw = window.location.hash.replace(/^#\/?/, '');
  if (!raw) return { page: 'overview' };

  const [page, ...rest] = raw.split('/');
  const id = PAGES.find((entry) => entry.id === page)?.id;

  if (id === 'services' && rest[0]) return { page: 'services', service: decodeURIComponent(rest[0]) };
  if (id === 'incidents' && rest[0]) return { page: 'incidents', incident: decodeURIComponent(rest[0]) };
  return { page: id ?? 'overview' };
}

function toHash(route: Route): string {
  if (route.page === 'services' && route.service) return `#/services/${encodeURIComponent(route.service)}`;
  if (route.page === 'incidents' && route.incident) return `#/incidents/${encodeURIComponent(route.incident)}`;
  return `#/${route.page}`;
}

export function App() {
  const [route, setRoute] = useState<Route>(parseHash);
  const live = useLive();

  useEffect(() => {
    const handler = () => setRoute(parseHash());
    window.addEventListener('hashchange', handler);
    // Normalise a bare URL to an explicit hash so the first entry in history is a route.
    if (!window.location.hash) window.location.replace('#/overview');
    return () => window.removeEventListener('hashchange', handler);
  }, []);

  const go = useCallback((next: Route) => {
    window.location.hash = toHash(next);
    setRoute(next);
  }, []);

  // The document itself scrolls, so a new view has to start from its top.
  const view = toHash(route);
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [view]);

  const overview = useApi(() => api.overview(), {
    intervalMs: 15_000,
    refreshKey: live.counters.metrics + live.counters.incident,
  });
  const config = useApi(() => api.config(), { intervalMs: 120_000 });

  const meta = useMemo(() => PAGES.find((entry) => entry.id === route.page) ?? PAGES[0]!, [route.page]);

  useEffect(() => {
    document.title = `${route.service ?? meta.title} · AIOps`;
  }, [meta.title, route.service]);

  return (
    <div className="app">
      <TopBar
        current={route.page}
        counts={overview.data?.counts}
        dryRun={config.data ? !config.data.healing.enabled : false}
      />

      <main className={`main${route.page === 'overview' ? ' main--wide' : ''}`} key={route.page}>
        {/* The landing page states the platform's condition as its own heading. */}
        {route.page !== 'overview' && (
          <header className="header">
            <h1>{route.service ?? meta.title}</h1>
            <p>{meta.subtitle}</p>
          </header>
        )}

        {route.page === 'overview' && <OverviewPage />}

        {route.page === 'services' &&
          (route.service ? (
            <ServiceDetailPage service={route.service} onBack={() => go({ page: 'services' })} />
          ) : (
            <ServicesIndex onSelect={(service) => go({ page: 'services', service })} />
          ))}

        {route.page === 'anomalies' && (
          <AnomaliesPage onSelectIncident={(incident) => go({ page: 'incidents', incident })} />
        )}

        {route.page === 'incidents' && (
          <IncidentsPage
            selectedId={route.incident ?? null}
            onSelect={(incident) => go(incident ? { page: 'incidents', incident } : { page: 'incidents' })}
            onSelectService={(service) => go({ page: 'services', service })}
          />
        )}

        {route.page === 'forecast' && <ForecastPage />}
        {route.page === 'automation' && <AutomationPage />}
        {route.page === 'chaos' && (
          <ChaosPage onSelectIncident={(incident) => go({ page: 'incidents', incident })} />
        )}
      </main>

      <footer className="footer">
        {config.data && (
          <>
            <span>Environment: {config.data.env}</span>
            <span>Metrics every {config.data.scrape_interval_seconds}s</span>
          </>
        )}
        <span>{live.eventsReceived.toLocaleString()} live events received</span>
      </footer>
    </div>
  );
}

/** The services index is just the health grid on its own, so it lives here. */
function ServicesIndex({ onSelect }: { onSelect: (service: string) => void }) {
  const live = useLive();
  const services = useApi(() => api.services(), { intervalMs: 10_000, refreshKey: live.counters.metrics });

  return (
    <div className="stack">
      {services.loading && services.data === null && <p className="empty">Loading services…</p>}
      {services.error && services.data === null && <p className="empty">{services.error}</p>}
      {services.data?.length === 0 && (
        <p className="empty">
          No service metrics yet. Start the stack; the metrics agent reports within a minute.
        </p>
      )}
      <div className="grid grid--services">
        {(services.data ?? []).map((service) => (
          <ServiceTile key={service.service} service={service} onSelect={onSelect} />
        ))}
      </div>
    </div>
  );
}
