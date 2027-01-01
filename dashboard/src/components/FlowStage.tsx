/**
 * The live map at the top of the landing page: every service, and the traffic between
 * them. The nodes are real links (keyboard and screen-reader friendly); the moving threads
 * sit behind them on a canvas that assistive technology ignores.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import type { ServiceHealth, Topology } from '../api/types';
import { formatDuration, formatNumber, formatPercent } from '../lib/format';
import { readReason, type Healing } from '../lib/health';
import { useGlide, useReducedMotion } from '../lib/motion';
import { statusLabel, statusTone, type Tone } from '../lib/status';
import { placeServices } from '../lib/topology';
import { FlowRenderer, type FlowLink } from './flowRenderer';

export type StageMode = 'live' | 'paused' | 'loading' | 'empty' | 'error';

/** One light stands for this many transactions; chosen so a busy platform still looks calm. */
const LIGHT_STEPS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000];
const MAX_LIGHTS_PER_SECOND = 16;

/** Below this width the map turns on its side and traffic runs top to bottom. */
const VERTICAL_BELOW = 720;

interface Size {
  width: number;
  height: number;
}

export function FlowStage({
  mode,
  services,
  topology,
  healing,
  beat,
  highlighted,
  onHighlight,
}: {
  mode: StageMode;
  services: ServiceHealth[];
  topology: Topology | null;
  healing: Map<string, Healing>;
  /** Changes whenever a batch of metrics arrives; each one sends a ripple out. */
  beat: number;
  highlighted: string | null;
  onHighlight: (service: string | null) => void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const threadsRef = useRef<HTMLCanvasElement>(null);
  const lightsRef = useRef<HTMLCanvasElement>(null);
  const rendererRef = useRef<FlowRenderer | null>(null);
  const [size, setSize] = useState<Size>({ width: 0, height: 0 });
  const reduced = useReducedMotion();
  const vertical = size.width < VERTICAL_BELOW;

  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const measure = () => setSize({ width: stage.clientWidth, height: stage.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);

  // The renderer runs only while the map can actually be seen.
  useEffect(() => {
    const threads = threadsRef.current;
    const lights = lightsRef.current;
    if (!threads || !lights) return;
    const renderer = new FlowRenderer(threads, lights);
    rendererRef.current = renderer;
    let onScreen = true;
    const sync = () => {
      if (onScreen && document.visibilityState === 'visible') renderer.start();
      else renderer.stop();
    };
    const observer = new IntersectionObserver(([entry]) => {
      onScreen = entry?.isIntersecting ?? true;
      sync();
    });
    observer.observe(threads);
    document.addEventListener('visibilitychange', sync);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', sync);
      renderer.stop();
      rendererRef.current = null;
    };
  }, []);

  useEffect(() => rendererRef.current?.setReduced(reduced), [reduced]);
  useEffect(() => rendererRef.current?.setFocus(highlighted), [highlighted]);

  const names = services.map((entry) => entry.service).join('|');
  const nodes = useMemo(() => {
    const placed = placeServices(names ? names.split('|') : [], topology?.edges ?? []);
    return placed.map((place) => ({
      ...place,
      // Room is left at each end for labels, and for traffic arriving from outside.
      x: vertical ? 0.26 + place.across * 0.48 : 0.19 + place.along * 0.62,
      y: vertical ? 0.15 + place.along * 0.62 : 0.17 + place.across * 0.55,
    }));
  }, [names, topology, vertical]);

  const { links, perLight } = useMemo(() => {
    if (size.width === 0) return { links: [] as FlowLink[], perLight: 1 };
    const { width, height } = size;

    if (mode === 'loading' || mode === 'empty' || mode === 'error') {
      const idle = { fromTone: 'idle' as Tone, toTone: 'idle' as Tone, ends: [], rate: 0, errorRatio: 0, moving: false };
      const at = (along: number) => (vertical ? { x: width / 2, y: along * height } : { x: along * width, y: height * 0.5 });
      // A broken connection is drawn as exactly that.
      const spans = mode === 'error' ? [[-0.02, 0.43], [0.57, 1.02]] : [[-0.02, 1.02]];
      return {
        perLight: 1,
        links: spans.map(([start = 0, end = 1], index) => ({
          ...idle,
          id: `${mode}-${index}`,
          from: at(start),
          to: at(end),
          delay: 0,
          looseStart: true,
          looseEnd: true,
        })),
      };
    }

    const byName = new Map(services.map((entry) => [entry.service, entry]));
    const spot = new Map(nodes.map((node) => [node.service, { x: node.x * width, y: node.y * height }]));
    const isLive = (name: string) => {
      const status = byName.get(name)?.status;
      return mode === 'live' && status !== 'stale' && status !== 'unknown';
    };
    const toneOf = (name: string): Tone => (mode === 'paused' ? 'idle' : statusTone(byName.get(name)?.status ?? 'unknown'));

    const edges = (topology?.edges ?? []).filter((edge) => spot.has(edge.from) && spot.has(edge.to));
    const entries = edges.length ? nodes.filter((node) => node.isEntry) : [];
    const tpsOf = (name: string) => byName.get(name)?.tps ?? 0;
    const total = edges.reduce((sum, edge) => sum + tpsOf(edge.from), 0) + entries.reduce((sum, node) => sum + tpsOf(node.service), 0);
    const perLight = LIGHT_STEPS.find((step) => total / step <= MAX_LIGHTS_PER_SECOND) ?? LIGHT_STEPS.at(-1)!;
    const layerOf = new Map(nodes.map((node) => [node.service, node.layer]));

    const arriving: FlowLink[] = entries.map((node) => {
      const to = spot.get(node.service)!;
      return {
        id: `in:${node.service}`,
        from: vertical ? { x: to.x, y: -12 } : { x: -12, y: to.y },
        to,
        fromTone: toneOf(node.service),
        toTone: toneOf(node.service),
        ends: [node.service],
        rate: tpsOf(node.service) / perLight,
        errorRatio: 0,
        moving: isLive(node.service),
        delay: 0,
        looseStart: true,
      };
    });
    const between: FlowLink[] = edges.map((edge) => ({
      id: `${edge.from}>${edge.to}`,
      from: spot.get(edge.from)!,
      to: spot.get(edge.to)!,
      fromTone: toneOf(edge.from),
      toTone: toneOf(edge.to),
      ends: [edge.from, edge.to],
      rate: tpsOf(edge.from) / perLight,
      errorRatio: byName.get(edge.to)?.error_ratio ?? 0,
      moving: isLive(edge.from) && isLive(edge.to),
      delay: 0.55 + (layerOf.get(edge.from) ?? 0) * 0.55,
    }));
    return { links: [...arriving, ...between], perLight };
  }, [mode, services, nodes, topology, size, vertical]);

  useEffect(() => {
    if (size.width === 0) return;
    rendererRef.current?.setScene({ width: size.width, height: size.height, vertical, links });
  }, [links, size, vertical]);

  const showNodes = mode === 'live' || mode === 'paused';
  const byName = new Map(services.map((entry) => [entry.service, entry]));

  return (
    <div className="stage-wrap">
      <div ref={stageRef} className={`stage${showNodes ? '' : ' stage--bare'}`}>
        <canvas ref={threadsRef} className="stage__canvas" aria-hidden="true" />
        <canvas ref={lightsRef} className="stage__canvas" aria-hidden="true" />
        {showNodes && size.width > 0 && (
          <ul className="stage__nodes" aria-label="Services on the live map">
            {nodes.map((node, index) => {
              const service = byName.get(node.service);
              if (!service) return null;
              return (
                <li
                  key={node.service}
                  className="stage__node"
                  style={{ left: `${node.x * 100}%`, top: `${node.y * 100}%`, animationDelay: `${0.25 + index * 0.12}s` }}
                >
                  <StageNode
                    service={service}
                    healing={healing.get(node.service) ?? null}
                    beat={beat}
                    paused={mode === 'paused'}
                    dimmed={highlighted !== null && highlighted !== node.service}
                    onHighlight={onHighlight}
                  />
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {mode === 'live' && links.length > 0 && (
        <p className="stage__key">
          One light is about {perLight === 1 ? 'one transaction' : `${perLight.toLocaleString()} transactions`}, red if it failed.
          Each ring segment is a running pod.
        </p>
      )}
      {mode === 'live' && !topology && services.length > 0 && (
        <p className="stage__key">The links between services could not be loaded, so only the services are shown.</p>
      )}
    </div>
  );
}

function StageNode({
  service,
  healing,
  beat,
  paused,
  dimmed,
  onHighlight,
}: {
  service: ServiceHealth;
  healing: Healing | null;
  beat: number;
  paused: boolean;
  dimmed: boolean;
  onHighlight: (service: string | null) => void;
}) {
  const tone = paused ? 'idle' : statusTone(service.status);
  const tps = useGlide(service.tps);
  const replicaChange = useReplicaChange(service.replicas);
  const silent = service.status === 'stale' || service.status === 'unknown';
  const reason = service.reasons[0] ? readReason(service.reasons[0]).text : null;
  // A restart briefly runs a second pod; only mention pods when no repair explains them. A
  // finished repair matters while the service is still recovering, not once it is healthy.
  const repair = healing && (healing.active || service.status !== 'healthy' || replicaChange) ? healing.text : null;
  const scaled = repair !== null && /scal(ed|ing) (out|in)/i.test(repair);
  const note = paused ? null : scaled && replicaChange ? `${repair}, ${replicaChange}` : (repair ?? replicaChange);

  return (
    <a
      href={`#/services/${encodeURIComponent(service.service)}`}
      className={`node node--${tone}${dimmed ? ' node--dimmed' : ''}`}
      onMouseEnter={() => onHighlight(service.service)}
      onMouseLeave={() => onHighlight(null)}
      onFocus={() => onHighlight(service.service)}
      onBlur={() => onHighlight(null)}
    >
      <span className="node__disc">
        {/* Remounting on a new beat or status replays the ripple once. */}
        {!silent && !paused && <span key={`beat-${beat}`} className="node__ripple" aria-hidden="true" />}
        <span key={`status-${service.status}`} className="node__flash" aria-hidden="true" />
        <PodRing pods={service.replicas} working={healing?.active ?? false} />
        <span className="node__tps" aria-hidden="true">{silent ? '–' : formatNumber(tps, tps < 10 ? 1 : 0)}</span>
        <span className="node__unit" aria-hidden="true">{silent ? 'no data' : 'tps'}</span>
      </span>
      <span className="node__name">{service.service}</span>
      <span className="node__state">
        {statusLabel(service.status)}
      </span>
      {note && <span className="node__note" key={note}>{note}</span>}
      <span className="node__more" aria-hidden="true">
        {service.status === 'healthy' || !reason
          ? `${formatPercent(service.error_ratio, 2)} errors, p99 ${formatDuration(service.latency_p99_seconds)}`
          : reason}
      </span>
      <span className="sr-only">
        {`${statusLabel(service.status)}. ${formatNumber(service.tps, 1)} transactions per second, ${service.replicas} replicas. ${reason ?? ''}`}
      </span>
    </a>
  );
}

const RING = 360;
const MAX_SEGMENTS = 12;

/** The ring is split into one segment per running pod, so scaling is visible as it happens. */
function PodRing({ pods, working }: { pods: number; working: boolean }) {
  const shown = pods > MAX_SEGMENTS ? 1 : pods;
  const gap = shown > 1 ? 10 : 0;
  const span = shown > 0 ? RING / shown : 0;
  return (
    <svg className="node__ring" viewBox="0 0 120 120" aria-hidden="true">
      <circle className="ring__track" cx="60" cy="60" r="54" />
      {Array.from({ length: shown }, (_, index) => (
        <circle
          key={index}
          className="ring__pod"
          cx="60"
          cy="60"
          r="54"
          pathLength={RING}
          style={{
            strokeDasharray: `${span - gap} ${RING - span + gap}`,
            transform: `rotate(${index * span + gap / 2 - 90}deg)`,
          }}
        />
      ))}
      {working && <circle className="ring__working" cx="60" cy="60" r="46" pathLength={RING} />}
    </svg>
  );
}

const CHANGE_SHOWN_MS = 15_000;

/** "1 → 3 pods" for a few seconds after the real pod count changes. */
function useReplicaChange(replicas: number): string | null {
  const previous = useRef(replicas);
  const [change, setChange] = useState<string | null>(null);
  useEffect(() => {
    if (previous.current === replicas) return;
    setChange(`${previous.current} → ${replicas} ${replicas === 1 ? 'pod' : 'pods'}`);
    previous.current = replicas;
  }, [replicas]);
  useEffect(() => {
    if (!change) return;
    const timer = window.setTimeout(() => setChange(null), CHANGE_SHOWN_MS);
    return () => window.clearTimeout(timer);
  }, [change]);
  return change;
}
