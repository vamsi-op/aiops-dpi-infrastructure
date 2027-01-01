/** Brand, navigation and live-connection state. Folds into a menu on narrow screens. */

import { useEffect, useRef, useState } from 'react';

import { useLive } from '../api/live';
import type { OverviewCounts } from '../api/types';
import { Badge } from './primitives';

export type PageId = 'overview' | 'services' | 'anomalies' | 'incidents' | 'forecast' | 'automation' | 'chaos';

const LINKS: { id: PageId; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'services', label: 'Services' },
  { id: 'anomalies', label: 'Anomalies' },
  { id: 'incidents', label: 'Incidents' },
  { id: 'forecast', label: 'Forecast' },
  { id: 'automation', label: 'Automation' },
  { id: 'chaos', label: 'Chaos' },
];

function countFor(page: PageId, counts?: OverviewCounts): { value: number; alert: boolean; label: string } | null {
  if (!counts) return null;
  const found = {
    incidents: { value: counts.open_incidents, alert: true, label: 'open' },
    anomalies: { value: counts.anomalies_24h, // Yesterday's anomalies are history; they are only alarming while something is open.
      alert: counts.critical_anomalies_24h > 0 && counts.open_incidents > 0, label: 'in 24 hours' },
    automation: { value: counts.actions_24h, alert: false, label: 'actions in 24 hours' },
    chaos: { value: counts.chaos_active, alert: true, label: 'running' },
  }[page as string];
  return found?.value ? found : null;
}

export function TopBar({ current, counts, dryRun }: { current: PageId; counts?: OverviewCounts; dryRun: boolean }) {
  const [open, setOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      toggleRef.current?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  return (
    <header className="topbar">
      <a className="brand" href="#/overview">
        <svg className="brand__mark" viewBox="0 0 32 32" aria-hidden="true">
          <path d="M2 9c12 0 16 14 28 14M2 16h28M2 23C14 23 18 9 30 9" />
          <circle cx="16" cy="16" r="4.5" />
        </svg>
        <span>
          <span className="brand__title">AIOPS Platform</span>
          <span className="brand__subtitle">DPI Services</span>
        </span>
      </a>
      {dryRun && <Badge tone="info" title="Healing actions are logged, not executed.">Dry run</Badge>}

      <nav id="main-nav" className={`nav${open ? ' nav--open' : ''}`} aria-label="Main navigation">
        {LINKS.map((link) => {
          const count = countFor(link.id, counts);
          return (
            <a
              key={link.id}
              href={`#/${link.id}`}
              className="nav__item"
              aria-current={current === link.id ? 'page' : undefined}
              onClick={() => setOpen(false)}
            >
              {link.label}
              {count && (
                <span className={`nav__count${count.alert ? ' nav__count--alert' : ''}`}>
                  {count.value}
                  <span className="sr-only"> {count.label}</span>
                </span>
              )}
            </a>
          );
        })}
      </nav>

      <Connection />
      <button
        ref={toggleRef}
        type="button"
        className="button topbar__toggle"
        aria-expanded={open}
        aria-controls="main-nav"
        onClick={() => setOpen(!open)}
      >
        {open ? 'Close' : 'Menu'}
      </button>
    </header>
  );
}

function Connection() {
  const live = useLive();
  return (
    <div className="topbar__live" role="status">
      {live.state === 'open' && (
        <Badge tone="ok" dot pulse title={`${live.eventsReceived} events received`}>Live</Badge>
      )}
      {live.state === 'connecting' && <Badge tone="warn" dot>Connecting</Badge>}
      {live.state === 'closed' && (
        <>
          <Badge tone="crit" dot title="The dashboard is polling; live push is unavailable.">Offline</Badge>
          <button type="button" className="button" onClick={live.reconnect}>Reconnect</button>
        </>
      )}
    </div>
  );
}
