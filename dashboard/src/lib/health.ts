/** Turns gateway health data into the plain sentences and cues the landing page shows. */

import type { HealingAction, Overview, ServiceHealth } from '../api/types';
import { formatDuration, formatPercent } from './format';
import type { Tone } from './status';

interface Reason {
  label: string;
  tone: Tone;
  text: string;
}

/**
 * The gateway explains a status as "p99 latency at 0.418 (warning above 0.25)". Units are
 * implied there, so spell them out. Anything in another form is shown untouched.
 */
export function readReason(raw: string): Reason {
  const match = /^(.+) at (\S+) \((warning|critical) above (\S+)\)$/.exec(raw);
  if (!match) return { label: '', tone: 'idle', text: raw.charAt(0).toUpperCase() + raw.slice(1) };
  const [, label = '', value = '', level, limit = ''] = match;
  const unit = (text: string) => {
    const number = Number(text);
    if (/ratio|cpu|memory/i.test(label)) return formatPercent(number, number < 0.1 ? 1 : 0).replace('.0%', '%');
    if (/latency|lag/i.test(label)) return formatDuration(number);
    return number.toLocaleString();
  };
  const name = label === 'error ratio' ? 'Error rate' : label === 'p99 latency' ? label : label.charAt(0).toUpperCase() + label.slice(1);
  return {
    label,
    tone: level === 'critical' ? 'crit' : 'warn',
    text: `${name} is ${unit(value)}, limit ${unit(limit)}`,
  };
}

/** Colour a metric only when the gateway itself named it as a reason for the status. */
export function metricTone(service: ServiceHealth, label: string): Tone | undefined {
  const found = service.reasons.map(readReason).find((reason) => reason.label === label);
  return found?.tone;
}

const WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
const count = (value: number) => WORDS[value] ?? String(value);
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export interface Headline {
  tone: Tone;
  title: string;
  detail: string;
  /** The service to look at first, when there is one. */
  service?: string;
}

export function headline(data: Overview): Headline {
  const { services, counts } = data;
  const withStatus = (...wanted: string[]) => services.filter((entry) => wanted.includes(entry.status));
  const critical = withStatus('critical');
  const degraded = withStatus('degraded');
  const silent = withStatus('stale', 'unknown');

  if (services.length === 0) {
    return {
      tone: 'idle',
      title: 'Waiting for the first metrics',
      detail: 'Start the simulator and metrics agent. The first samples arrive within a minute.',
    };
  }

  const [worst] = critical.length ? critical : degraded;
  if (worst) {
    const group = critical.length ? critical : degraded;
    const word = critical.length ? 'critical' : 'degraded';
    const others = critical.length ? degraded.length : 0;
    const first = worst.reasons[0] ? `${readReason(worst.reasons[0]).text}.` : '';
    return {
      tone: critical.length ? 'crit' : 'warn',
      title: group.length === 1 ? `${worst.service} is ${word}` : `${capital(count(group.length))} services are ${word}`,
      detail: [
        group.length === 1 ? first : `${group.map((entry) => entry.service).join(', ')}.`,
        others > 0 ? `${capital(count(others))} more ${others === 1 ? 'service is' : 'services are'} degraded.` : '',
      ].filter(Boolean).join(' '),
      service: worst.service,
    };
  }

  if (silent.length === services.length) {
    return { tone: 'idle', title: 'No service is reporting', detail: 'The last samples are too old to trust.' };
  }
  if (silent[0]) {
    return {
      tone: 'idle',
      title: silent.length === 1 ? `${silent[0].service} has gone quiet` : `${capital(count(silent.length))} services have gone quiet`,
      detail: 'No recent samples from there. Everything else is healthy.',
      service: silent[0].service,
    };
  }

  const open = counts.open_incidents;
  return {
    tone: 'ok',
    title: services.length === 1 ? 'The service is healthy' : `All ${count(services.length)} services are healthy`,
    detail:
      open > 0
        ? `${capital(count(open))} ${open === 1 ? 'incident is' : 'incidents are'} still open.`
        : 'Payments are flowing and nothing needs your attention.',
  };
}

const PLAYBOOKS: Record<string, { name: string; doing: string; done: string }> = {
  restart_on_oom: { name: 'Restart', doing: 'Restarting', done: 'Restarted' },
  circuit_break_cascade: { name: 'Circuit breaker', doing: 'Opening circuit breaker', done: 'Circuit breaker opened' },
  rollback_bad_deploy: { name: 'Rollback', doing: 'Rolling back', done: 'Rolled back' },
  scale_out_preemptive: { name: 'Scale out', doing: 'Scaling out', done: 'Scaled out' },
  scale_in_idle: { name: 'Scale in', doing: 'Scaling in', done: 'Scaled in' },
  clear_queue_backlog: { name: 'Clear queue', doing: 'Clearing the queue', done: 'Queue cleared' },
};

export function playbookName(playbook: string): string {
  return PLAYBOOKS[playbook]?.name ?? playbook;
}

export interface Healing {
  /** "Restarting", or "Restarted, circuit breaker opened" when several ran together. */
  text: string;
  active: boolean;
  finishedAt: string | null;
}

/**
 * Error rates are measured over five minutes, so a repaired service still reads as
 * unhealthy for about that long. The repair stays on the map until the numbers catch up;
 * otherwise a red service would look as if nobody had acted on it.
 */
const RECENT_MS = 6 * 60_000;
/** How long an action is believed to still be running. */
const RUNNING_MS = 10 * 60_000;

/** What the platform is doing to a service now, or has recently finished doing. */
export function healingFor(service: string, actions: HealingAction[], now: number): Healing | null {
  const mine = actions
    .filter((action) => action.target_service === service && !action.dry_run)
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));

  const running = mine.filter(
    (action) => action.status === 'running' && now - Date.parse(action.created_at) < RUNNING_MS,
  );
  const endOf = (action: HealingAction) => action.finished_at ?? action.created_at;
  const finished = mine.filter(
    (action) => action.status === 'succeeded' && now - Date.parse(endOf(action)) < RECENT_MS,
  );
  const active = running.length > 0;
  const shown = active ? running : finished;
  if (shown.length === 0) return null;

  const phrases = shown.map((action) => {
    const words = PLAYBOOKS[action.playbook];
    return (active ? words?.doing : words?.done) ?? action.playbook;
  });
  const text = [...new Set(phrases)]
    .map((phrase, index) => (index === 0 ? phrase : phrase.charAt(0).toLowerCase() + phrase.slice(1)))
    .join(', ');
  const ends = shown.map(endOf).sort((a, b) => Date.parse(b) - Date.parse(a));
  return { text, active, finishedAt: active ? null : (ends[0] ?? null) };
}
