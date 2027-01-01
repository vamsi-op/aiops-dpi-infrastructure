/**
 * Small traffic trend with no axes. Plain SVG rather than recharts: several of these
 * redraw on every metrics batch, and they need nothing a charting library provides.
 */

import { useId } from 'react';

import type { Point } from '../api/types';
import type { Tone } from '../lib/status';

const WIDTH = 200;
const HEIGHT = 40;
const PAD = 3;

export function Sparkline({ data, tone = 'ok' }: { data: Point[]; tone?: Tone }) {
  const gradient = useId();
  if (data.length < 2) return <div className="spark" aria-hidden="true" />;

  // Measured from zero, so a flat line looks flat and a real dip looks like one.
  const top = Math.max(...data.map((point) => point.tps), 0.001);
  const at = (point: Point, index: number): [number, number] => [
    (index / (data.length - 1)) * WIDTH,
    HEIGHT - PAD - (point.tps / top) * (HEIGHT - PAD * 2),
  ];
  const line = data.map((point, index) => at(point, index).map((value) => value.toFixed(1)).join(',')).join(' L');
  const [, lastY] = at(data[data.length - 1]!, data.length - 1);

  return (
    <div className={`spark spark--${tone}`} aria-hidden="true">
      <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none">
        <defs>
          <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="currentColor" stopOpacity={0.28} />
            <stop offset="100%" stopColor="currentColor" stopOpacity={0} />
          </linearGradient>
        </defs>
        <path d={`M${line} L${WIDTH},${HEIGHT} L0,${HEIGHT} Z`} fill={`url(#${gradient})`} />
        <path d={`M${line}`} className="spark__line" />
      </svg>
      <span className="spark__now" style={{ top: `${(lastY / HEIGHT) * 100}%` }} />
    </div>
  );
}
