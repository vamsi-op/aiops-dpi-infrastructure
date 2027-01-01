/**
 * One timeline of what went wrong and what the platform did about it: anomalies,
 * incidents and healing actions merged in time order, so detection, diagnosis and repair
 * read as a single story instead of three tables to cross-reference.
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import type { AsyncState } from '../api/hooks';
import type { Anomaly, HealingAction, Incident } from '../api/types';
import { formatDateTime, formatNumber, formatPercent, formatRelative, humanise } from '../lib/format';
import { playbookName } from '../lib/health';
import { actionLabel, actionTone, incidentTone, severityTone, type Tone } from '../lib/status';
import { Badge, Empty, Loading, Notice } from './primitives';

type Kind = 'incidents' | 'anomalies' | 'automation';

interface Entry {
  id: string;
  kind: Kind;
  at: string;
  title: string;
  detail: string;
  badge: string;
  tone: Tone;
  href: string;
}

const FILTERS: { id: Kind | 'all'; label: string }[] = [
  { id: 'all', label: 'Everything' },
  { id: 'incidents', label: 'Incidents' },
  { id: 'anomalies', label: 'Anomalies' },
  { id: 'automation', label: 'Healing' },
];
const EMPTY: Record<Kind | 'all', string> = {
  all: 'No incidents, anomalies or healing actions in the last 24 hours.',
  incidents: 'No incidents recorded.',
  anomalies: 'No anomalies detected in the last 24 hours.',
  automation: 'No remediation actions in the last 24 hours.',
};
const COLLAPSED = 7;

const ICONS: Record<Kind, ReactNode> = {
  anomalies: <path d="M2 11h4l2.5-7 3 12L14 9l1.5 2H18" />,
  incidents: <path d="M10 2.5 18 17H2L10 2.5Zm0 5.5v4m0 2.2v.3" />,
  automation: <path d="M16.5 10a6.5 6.5 0 1 1-2-4.7M15 2v3.6h-3.6M10 7v6M7 10h6" />,
};

function toEntries(incidents: Incident[], anomalies: Anomaly[], actions: HealingAction[]): Entry[] {
  const entries: Entry[] = [
    ...incidents.map((incident): Entry => {
      const cause = incident.hypotheses[0];
      const because = cause
        ? `Cause: ${cause.category}${cause.target ? `, ${cause.target}` : ''} (${formatPercent(cause.confidence, 0)} confidence).`
        : 'Cause unknown.';
      return {
        id: incident.incident_id,
        kind: 'incidents',
        at: incident.opened_at,
        title: incident.title || incident.incident_id,
        detail: `${because} Affects ${incident.affected_services.join(', ') || 'no named service'}.`,
        badge: humanise(incident.status),
        tone: incidentTone(incident.status),
        href: `#/incidents/${encodeURIComponent(incident.incident_id)}`,
      };
    }),
    ...anomalies.map((anomaly): Entry => ({
      id: anomaly.anomaly_id,
      kind: 'anomalies',
      at: anomaly.detected_at,
      title: `${humanise(anomaly.kind)} on ${anomaly.service}`,
      detail: `Anomaly score ${formatNumber(anomaly.score, 2)}`,
      badge: humanise(anomaly.severity),
      tone: severityTone(anomaly.severity),
      href: anomaly.incident_id ? `#/incidents/${encodeURIComponent(anomaly.incident_id)}` : '#/anomalies',
    })),
    ...actions.map((action): Entry => {
      const { actual_replicas_before: before, actual_replicas_after: after } = action;
      const scaled = before != null && after != null && before !== after;
      return {
        id: action.action_id,
        kind: 'automation',
        at: action.created_at,
        title: `${playbookName(action.playbook)} on ${action.target_service}`,
        detail: scaled ? `${before} → ${after} replicas, playbook ${action.playbook}` : `Playbook ${action.playbook}`,
        badge: actionLabel(action.status),
        tone: actionTone(action.status),
        href: '#/automation',
      };
    }),
  ];
  return entries.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

export function Story({
  incidents,
  anomalies,
  actions,
}: {
  incidents: AsyncState<Incident[]>;
  anomalies: AsyncState<Anomaly[]>;
  actions: AsyncState<HealingAction[]>;
}) {
  const [filter, setFilter] = useState<Kind | 'all'>('all');
  const [expanded, setExpanded] = useState(false);

  const entries = useMemo(
    () => toEntries(incidents.data ?? [], anomalies.data ?? [], actions.data ?? []),
    [incidents.data, anomalies.data, actions.data],
  );
  const sources = { incidents, anomalies, automation: actions };
  const relevant = filter === 'all' ? Object.values(sources) : [sources[filter]];
  const loading = relevant.some((source) => source.loading && source.data === null);
  const failed = relevant.find((source) => source.error && source.data === null);
  const matching = entries.filter((entry) => filter === 'all' || entry.kind === filter);
  const shown = expanded ? matching : matching.slice(0, COLLAPSED);

  // Only entries that turn up after the first load slide in; the first load does not.
  const seen = useRef<Set<string> | null>(null);
  const isNew = (id: string) => seen.current !== null && !seen.current.has(id);
  useEffect(() => {
    if (!loading) seen.current = new Set(entries.map((entry) => entry.id));
  }, [entries, loading]);

  return (
    <section className="panel" aria-labelledby="story-title">
      <div className="panel__head">
        <h2 id="story-title">What happened, and what was done</h2>
        <div className="segmented" role="group" aria-label="Show">
          {FILTERS.map((option) => (
            <button
              key={option.id}
              type="button"
              aria-pressed={filter === option.id}
              onClick={() => {
                setFilter(option.id);
                setExpanded(false);
              }}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>

      {failed && (
        <Notice tone="crit">
          Part of this timeline could not be loaded: {failed.error}{' '}
          <button
            type="button"
            className="row-button"
            onClick={() => relevant.forEach((source) => source.error && source.reload())}
          >
            Retry
          </button>
        </Notice>
      )}
      {loading && matching.length === 0 && <Loading rows={5} label="Loading recent events" />}
      {!loading && !failed && matching.length === 0 && <Empty>{EMPTY[filter]}</Empty>}

      {shown.length > 0 && (
        <ol className="story">
          {shown.map((entry) => (
            <li key={`${entry.kind}-${entry.id}`} className={`story__item${isNew(entry.id) ? ' story__item--new' : ''}`}>
              <span className={`story__icon story__icon--${entry.tone}`}>
                <svg viewBox="0 0 20 20" aria-hidden="true">{ICONS[entry.kind]}</svg>
              </span>
              <div className="story__body">
                <a href={entry.href} className="story__title">{entry.title}</a>
                <p className="story__detail">{entry.detail}</p>
              </div>
              <div className="story__side">
                <Badge tone={entry.tone}>{entry.badge}</Badge>
                <time dateTime={entry.at} title={formatDateTime(entry.at)}>{formatRelative(entry.at)}</time>
              </div>
            </li>
          ))}
        </ol>
      )}

      <div className="panel__foot">
        {matching.length > COLLAPSED && (
          <button type="button" className="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {expanded ? 'Show fewer' : `Show ${matching.length - COLLAPSED} more`}
          </button>
        )}
        {filter !== 'all' && <a href={`#/${filter}`}>Open the {filter} page</a>}
      </div>
    </section>
  );
}
