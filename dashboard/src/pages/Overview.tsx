/**
 * Landing page: platform state at a glance, then each service, then what happened.
 *
 * Ordering is deliberate. Someone arriving mid-incident needs, in this order: is anything
 * broken, which service, and what has the platform already done about it. The first is
 * answered by one sentence and the colour of the live map; the rest is there on demand.
 */

import { useMemo, useState, type ReactNode } from 'react';

import { api } from '../api/client';
import { useApi } from '../api/hooks';
import { useLive } from '../api/live';
import { FlowStage, type StageMode } from '../components/FlowStage';
import { LiveFeed } from '../components/LiveFeed';
import { Loading } from '../components/primitives';
import { ServiceRows } from '../components/ServiceRows';
import { Story } from '../components/Story';
import { formatDuration, formatNumber, formatPercent, formatRelative } from '../lib/format';
import { headline, healingFor, type Headline, type Healing } from '../lib/health';
import { useGlide, useNow } from '../lib/motion';
import type { Overview } from '../api/types';

const REFRESH_MS = 10_000;

export function OverviewPage() {
  const live = useLive();
  const now = useNow(5_000);
  const [highlighted, setHighlighted] = useState<string | null>(null);

  // Metric events nudge the refresh, so the page updates as soon as the agent publishes
  // rather than waiting out the full poll interval.
  const overview = useApi(() => api.overview(), {
    intervalMs: REFRESH_MS,
    refreshKey: live.counters.metrics + live.counters.anomaly,
  });
  const topology = useApi(() => api.topology(), { intervalMs: 300_000 });
  const incidents = useApi(() => api.incidents({ limit: 6 }), {
    intervalMs: 20_000,
    refreshKey: live.counters.incident,
  });
  const anomalies = useApi(() => api.anomalies({ hours: 24, limit: 8 }), {
    intervalMs: 20_000,
    refreshKey: live.counters.anomaly,
  });
  const actions = useApi(() => api.actions({ hours: 24, limit: 30 }), {
    intervalMs: 20_000,
    refreshKey: live.counters.action,
  });

  const data = overview.data;
  const services = useMemo(() => data?.services ?? [], [data]);
  const healing = useMemo(() => {
    const found = new Map<string, Healing>();
    for (const { service } of services) {
      const state = healingFor(service, actions.data ?? [], now);
      if (state) found.set(service, state);
    }
    return found;
  }, [services, actions.data, now]);

  let mode: StageMode = 'live';
  let summary: Headline;
  if (!data) {
    mode = overview.error ? 'error' : 'loading';
    summary = overview.error
      ? { tone: 'crit', title: 'The platform can’t be reached', detail: overview.error }
      : { tone: 'idle', title: 'Checking the platform', detail: 'Reading the latest metrics.' };
  } else {
    if (services.length === 0) mode = 'empty';
    else if (overview.error) mode = 'paused';
    summary = headline(data);
    if (mode === 'paused') {
      // Old data must not keep claiming that all is well.
      summary = {
        tone: 'idle',
        title: 'Live updates have stopped',
        detail: `The map shows the last reading, from ${formatRelative(overview.lastUpdated)}: ${summary.title}.`,
      };
    }
  }
  const repair = summary.service ? healing.get(summary.service) : undefined;

  return (
    <div className={`overview overview--${summary.tone}`}>
      <section className="hero" aria-label="Platform status">
        <div className="hero__text">
          <h1 key={summary.title} className="hero__title"><Title text={summary.title} /></h1>
          <p className="hero__detail">
            {summary.detail}
            {repair && mode === 'live' && (
              <span className="hero__repair">
                {repair.active
                  ? `${repair.text} now.`
                  : `${repair.text} ${formatRelative(repair.finishedAt)}. Rates cover five minutes, so they take time to clear.`}
              </span>
            )}
            {mode === 'live' && data && data.counts.chaos_active > 0 && (
              <a href="#/chaos">
                {data.counts.chaos_active === 1 ? 'A chaos experiment is' : `${data.counts.chaos_active} chaos experiments are`} running
              </a>
            )}
          </p>
          {overview.error && (
            <div className="hero__paused" role="alert">
              {data && <span>{overview.error}</span>}
              <button type="button" className="button button--strong" onClick={overview.reload}>
                Try again
              </button>
            </div>
          )}
        </div>

        <FlowStage
          mode={mode}
          services={services}
          topology={topology.data}
          healing={healing}
          beat={live.counters.metrics}
          highlighted={highlighted}
          onHighlight={setHighlighted}
        />

        {data && services.length > 0 && <Vitals data={data} />}
      </section>

      {/* Tells a screen reader when the overall state changes, without re-reading the page. */}
      <p className="sr-only" role="status">{summary.title}</p>

      {(mode === 'loading' || services.length > 0) && (
        <section className="panel" aria-labelledby="services-title">
          <div className="panel__head">
            <h2 id="services-title">Service health</h2>
            {data && <p className="panel__hint">{tally(data)}, updated {formatRelative(overview.lastUpdated)}</p>}
          </div>
          {data ? (
            <ServiceRows services={services} healing={healing} highlighted={highlighted} onHighlight={setHighlighted} />
          ) : (
            <Loading rows={5} label="Loading services" />
          )}
        </section>
      )}

      {mode !== 'error' && (
        <div className="overview__history">
          <Story incidents={incidents} anomalies={anomalies} actions={actions} />
          <LiveFeed />
        </div>
      )}

      {/* With no services yet, the heading already says what the note would. */}
      {services.length > 0 && data && data.pipeline.notes.length > 0 && (
        <ul className="overview__notes" aria-label="Platform notes">
          {data.pipeline.notes.map((note) => <li key={note}>{note}</li>)}
        </ul>
      )}
    </div>
  );
}

/** The state word carries the colour, so it can be read from the back of a room. */
function Title({ text }: { text: string }) {
  const at = text.lastIndexOf(' ') + 1;
  const word = text.slice(at);
  if (!['healthy', 'degraded', 'critical'].includes(word)) return <>{text}</>;
  return <>{text.slice(0, at)}<span className="hero__state">{word}</span></>;
}

function tally({ totals }: Overview): string {
  return [
    `${totals.services_healthy} healthy`,
    `${totals.services_degraded} degraded`,
    `${totals.services_critical} critical`,
    `${totals.services_stale} no data`,
  ].filter((part) => !part.startsWith('0 ')).join(', ');
}

/** The platform totals, set as one quiet line under the map. */
function Vitals({ data }: { data: Overview }) {
  const { totals, counts } = data;
  const tps = useGlide(totals.tps);
  const errors = useGlide(totals.error_ratio);
  const latency = useGlide(totals.latency_p99_seconds);

  return (
    <dl className="vitals">
      <Vital label="Throughput" foot={`across ${totals.services_total} services`}>
        {formatNumber(tps, 1)}<small>tps</small>
      </Vital>
      <Vital label="Error rate" foot="weighted by traffic">{formatPercent(errors, 2)}</Vital>
      <Vital label="Slowest p99" foot="slowest service right now">{formatDuration(latency)}</Vital>
      <Vital label="Open incidents" foot={`${counts.anomalies_24h} anomalies in 24h`} href="#/incidents" alert={counts.open_incidents > 0}>
        {counts.open_incidents}
      </Vital>
      <Vital
        label="Remediations in 24h"
        foot={`${counts.actions_succeeded_24h} succeeded, ${counts.actions_blocked_24h} blocked by safety rails`}
        href="#/automation"
      >
        {counts.actions_24h}
      </Vital>
    </dl>
  );
}

function Vital({ label, foot, href, alert = false, children }: {
  label: string;
  foot: string;
  href?: string;
  alert?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={`vital${alert ? ' vital--alert' : ''}`}>
      <dt>{href ? <a href={href}>{label}</a> : label}</dt>
      <dd className="vital__value">{children}</dd>
      <dd className="vital__foot">{foot}</dd>
    </div>
  );
}
