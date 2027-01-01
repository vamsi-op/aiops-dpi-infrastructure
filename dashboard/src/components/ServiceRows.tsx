/**
 * Service health as aligned rows, so one column can be compared down all services. A
 * value takes a colour only when the gateway named it as the reason for the status, which
 * keeps a healthy list quiet and makes the one bad number easy to find.
 */

import type { ReactNode } from 'react';

import type { ServiceHealth } from '../api/types';
import { formatCompact, formatDuration, formatNumber, formatPercent, formatRelative } from '../lib/format';
import { metricTone, readReason, type Healing } from '../lib/health';
import { statusLabel, statusTone, type Tone } from '../lib/status';
import { Bar } from './primitives';
import { Sparkline } from './Sparkline';

export function ServiceRows({
  services,
  healing,
  highlighted,
  onHighlight,
}: {
  services: ServiceHealth[];
  healing: Map<string, Healing>;
  highlighted: string | null;
  onHighlight: (service: string | null) => void;
}) {
  return (
    <div className="services">
      {/* Hidden from assistive technology: every value below carries its own label. */}
      <div className="services__head" aria-hidden="true">
        <span>Service</span>
        <span>Traffic, last hour</span>
        <span>TPS</span>
        <span>Errors</span>
        <span>p99</span>
        <span>Replicas</span>
        <span>CPU</span>
        <span>Memory</span>
      </div>
      <ul className="services__list">
        {services.map((service) => (
          <ServiceRow
            key={service.service}
            service={service}
            healing={healing.get(service.service) ?? null}
            highlighted={highlighted === service.service}
            onHighlight={onHighlight}
          />
        ))}
      </ul>
    </div>
  );
}

function ServiceRow({
  service,
  healing,
  highlighted,
  onHighlight,
}: {
  service: ServiceHealth;
  healing: Healing | null;
  highlighted: boolean;
  onHighlight: (service: string | null) => void;
}) {
  const tone = statusTone(service.status);
  const extras = [
    service.open_anomalies > 0
      ? `${service.open_anomalies} ${service.open_anomalies === 1 ? 'anomaly' : 'anomalies'} in 1h`
      : 'no anomalies in 1h',
    service.queue_depth > 0 ? `queue ${formatCompact(service.queue_depth)}` : null,
    service.settlement_lag_seconds > 0 ? `settlement ${formatDuration(service.settlement_lag_seconds)} behind` : null,
    `seen ${formatRelative(service.last_seen)}`,
  ].filter(Boolean);

  return (
    <li
      className={`service service--${tone}${highlighted ? ' service--highlighted' : ''}`}
      onMouseEnter={() => onHighlight(service.service)}
      onMouseLeave={() => onHighlight(null)}
    >
      <div className="service__who">
        <a className="service__name" href={`#/services/${encodeURIComponent(service.service)}`}>
          {service.service}
        </a>
        <span className={`state state--${tone}`}>
          {statusLabel(service.status)}
          {healing && (healing.active || tone !== 'ok') && <span className="state__healing">{healing.text}</span>}
        </span>
      </div>
      <Sparkline data={service.sparkline} tone={tone} />
      <Metric label="TPS">{formatNumber(service.tps, 1)}</Metric>
      <Metric label="Errors" tone={metricTone(service, 'error ratio')}>{formatPercent(service.error_ratio, 2)}</Metric>
      <Metric label="p99" tone={metricTone(service, 'p99 latency')}>{formatDuration(service.latency_p99_seconds)}</Metric>
      <Metric label="Replicas">{service.replicas}</Metric>
      <Metric label="CPU" tone={metricTone(service, 'CPU')}>
        {formatPercent(service.cpu_utilisation_ratio, 0)}
        <Bar value={service.cpu_utilisation_ratio} warning={0.75} critical={0.9} label={`${service.service} CPU`} />
      </Metric>
      <Metric label="Memory" tone={metricTone(service, 'memory')}>
        {formatPercent(service.memory_utilisation_ratio, 0)}
        <Bar value={service.memory_utilisation_ratio} warning={0.8} critical={0.92} label={`${service.service} memory`} />
      </Metric>
      <p className="service__extra">
        {service.reasons.map((reason) => (
          <span key={reason} className="service__reason">{readReason(reason).text}</span>
        ))}
        <span>{extras.join(', ')}</span>
      </p>
    </li>
  );
}

function Metric({ label, tone, children }: { label: string; tone?: Tone; children: ReactNode }) {
  return (
    <div className={`service__metric${tone ? ` service__metric--${tone}` : ''}`}>
      <span className="service__label">{label}</span>
      {children}
    </div>
  );
}
