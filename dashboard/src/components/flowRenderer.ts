/**
 * Draws the traffic between services: bundles of fine threads with lights moving along
 * them, on a canvas behind the service nodes.
 *
 * What the picture means (and why nothing here is decoration pretending to be data):
 *  - lights leave a service at a rate proportional to its real TPS
 *  - a light is red with a probability equal to the receiving service's real error ratio
 *  - a bundle takes the colour of the services at each end, and shakes when the receiving
 *    one is unhealthy
 *  - threads next to a silent service go grey and stop
 *
 * Canvas rather than SVG because every thread moves every frame; a few hundred animated
 * SVG paths would cost far more. Threads drift slowly, so they sit on their own canvas
 * and redraw every other frame, while the lights above them get every frame. Drawing stops completely when the tab is hidden or the
 * map is scrolled out of view, and quality drops by itself on a slow machine.
 */

import type { Tone } from '../lib/status';

export interface FlowPoint {
  x: number;
  y: number;
}

export interface FlowLink {
  id: string;
  from: FlowPoint;
  to: FlowPoint;
  fromTone: Tone;
  toTone: Tone;
  /** Service names at each end, for highlighting. */
  ends: string[];
  /** Lights per second. */
  rate: number;
  errorRatio: number;
  moving: boolean;
  /** Seconds to wait before this bundle is drawn in for the first time. */
  delay: number;
  /** An end that is not tied to a node spreads out instead of converging. */
  looseStart?: boolean;
  looseEnd?: boolean;
}

export interface FlowScene {
  width: number;
  height: number;
  vertical: boolean;
  links: FlowLink[];
}

type Rgb = [number, number, number];

const COLOURS: Record<Tone, Rgb> = {
  ok: [94, 222, 196],
  warn: [245, 186, 84],
  crit: [255, 122, 107],
  info: [140, 196, 238],
  accent: [190, 232, 243],
  idle: [112, 138, 146],
};
const SHAKE: Partial<Record<Tone, number>> = { warn: 0.35, crit: 1 };

const SAMPLES = 36;
const THREADS = 14;
const REVEAL_SECONDS = 1.3;
/** Above this many milliseconds of drawing per frame, switch to the lighter version. */
const SLOW_FRAME_MS = 7;

interface Light {
  thread: number;
  u: number;
  failed: boolean;
}

interface Bundle {
  link: FlowLink;
  px: Float32Array;
  py: Float32Array;
  nx: Float32Array;
  ny: Float32Array;
  length: number;
  fromColour: Rgb;
  toColour: Rgb;
  shake: number;
  motion: number;
  presence: number;
  age: number;
  phase: number;
  due: number;
  lights: Light[];
}

const approach = (value: number, target: number, amount: number) => value + (target - value) * amount;
const rgba = (c: Rgb, alpha: number) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${alpha})`;

function glowSprite(colour: Rgb): HTMLCanvasElement {
  const sprite = document.createElement('canvas');
  sprite.width = 32;
  sprite.height = 32;
  const context = sprite.getContext('2d');
  if (context) {
    const gradient = context.createRadialGradient(16, 16, 0, 16, 16, 16);
    gradient.addColorStop(0, rgba([255, 255, 255], 0.95));
    gradient.addColorStop(0.16, rgba(colour, 0.85));
    gradient.addColorStop(0.45, rgba(colour, 0.22));
    gradient.addColorStop(1, rgba(colour, 0));
    context.fillStyle = gradient;
    context.fillRect(0, 0, 32, 32);
  }
  return sprite;
}

export class FlowRenderer {
  private readonly threads: CanvasRenderingContext2D | null;
  private readonly lights: CanvasRenderingContext2D | null;
  private scene: FlowScene | null = null;
  private bundles = new Map<string, Bundle>();
  private focus: string | null = null;
  private reduced = false;
  private running = false;
  private frame = 0;
  private last = 0;
  private clock = 0;
  private cost = 0;
  private light = false;
  private frames = 0;
  private readonly goodSprite = glowSprite(COLOURS.ok);
  private readonly warnSprite = glowSprite(COLOURS.warn);
  private readonly failedSprite = glowSprite(COLOURS.crit);

  constructor(threads: HTMLCanvasElement, lights: HTMLCanvasElement) {
    this.threads = threads.getContext('2d');
    this.lights = lights.getContext('2d');
  }

  setScene(scene: FlowScene) {
    const resized = this.scene?.width !== scene.width || this.scene?.height !== scene.height;
    this.scene = scene;
    if (resized) {
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      for (const context of [this.threads, this.lights]) {
        if (!context) continue;
        context.canvas.width = Math.round(scene.width * ratio);
        context.canvas.height = Math.round(scene.height * ratio);
        context.setTransform(ratio, 0, 0, ratio, 0, 0);
      }
    }

    const next = new Map<string, Bundle>();
    scene.links.forEach((link, index) => {
      // Keep the existing bundle so colour and movement ease into the new state.
      const bundle = this.bundles.get(link.id) ?? this.createBundle(link, index);
      bundle.link = link;
      this.trace(bundle, scene.vertical);
      next.set(link.id, bundle);
    });
    this.bundles = next;
    if (this.reduced || resized) this.still();
  }

  setFocus(service: string | null) {
    this.focus = service;
    if (this.reduced) this.still();
  }

  setReduced(reduced: boolean) {
    this.reduced = reduced;
    if (reduced) {
      this.halt();
      this.still();
    } else if (this.running) {
      this.resume();
    }
  }

  start() {
    this.running = true;
    if (this.reduced) this.still();
    else this.resume();
  }

  stop() {
    this.running = false;
    this.halt();
  }

  private resume() {
    this.halt();
    this.last = performance.now();
    this.frame = requestAnimationFrame(this.tick);
  }

  private halt() {
    cancelAnimationFrame(this.frame);
  }

  private createBundle(link: FlowLink, index: number): Bundle {
    return {
      link,
      px: new Float32Array(SAMPLES + 1),
      py: new Float32Array(SAMPLES + 1),
      nx: new Float32Array(SAMPLES + 1),
      ny: new Float32Array(SAMPLES + 1),
      length: 1,
      fromColour: [...COLOURS[link.fromTone]],
      toColour: [...COLOURS[link.toTone]],
      shake: SHAKE[link.toTone] ?? 0,
      motion: link.moving ? 1 : 0,
      presence: 1,
      age: -link.delay,
      phase: index * 1.9,
      due: Math.random(),
      lights: [],
    };
  }

  /** Centre line of a bundle as sampled points plus normals. */
  private trace(bundle: Bundle, vertical: boolean) {
    const { from, to } = bundle.link;
    const bend = 0.5;
    const c1 = vertical
      ? { x: from.x, y: from.y + (to.y - from.y) * bend }
      : { x: from.x + (to.x - from.x) * bend, y: from.y };
    const c2 = vertical
      ? { x: to.x, y: to.y - (to.y - from.y) * bend }
      : { x: to.x - (to.x - from.x) * bend, y: to.y };
    let length = 0;
    for (let i = 0; i <= SAMPLES; i += 1) {
      const t = i / SAMPLES;
      const s = 1 - t;
      const a = s * s * s;
      const b = 3 * s * s * t;
      const c = 3 * s * t * t;
      const d = t * t * t;
      const x = a * from.x + b * c1.x + c * c2.x + d * to.x;
      const y = a * from.y + b * c1.y + c * c2.y + d * to.y;
      bundle.px[i] = x;
      bundle.py[i] = y;
      const dx = 3 * s * s * (c1.x - from.x) + 6 * s * t * (c2.x - c1.x) + 3 * t * t * (to.x - c2.x);
      const dy = 3 * s * s * (c1.y - from.y) + 6 * s * t * (c2.y - c1.y) + 3 * t * t * (to.y - c2.y);
      const size = Math.hypot(dx, dy) || 1;
      bundle.nx[i] = -dy / size;
      bundle.ny[i] = dx / size;
      if (i > 0) length += Math.hypot(x - bundle.px[i - 1]!, y - bundle.py[i - 1]!);
    }
    bundle.length = Math.max(length, 1);
  }

  /** Sideways distance of one thread from the centre line at position `u`. */
  private offset(bundle: Bundle, thread: number, u: number): number {
    const { looseStart, looseEnd } = bundle.link;
    const open = looseStart ? 1 : Math.min(1, Math.sin(Math.min(u, 0.5) * Math.PI));
    const close = looseEnd ? 1 : Math.min(1, Math.sin(Math.min(1 - u, 0.5) * Math.PI));
    const envelope = Math.min(open, close);
    const spread = Math.min(34, 12 + bundle.length * 0.045);
    const lane = (thread / (THREADS - 1)) * 2 - 1;
    const drift = this.clock * (0.22 + (thread % 5) * 0.035);
    const weave = Math.sin(bundle.phase + thread * 1.7 + u * (2.6 + (thread % 3) * 0.9) + drift);
    let value = (lane * 0.55 + weave * 0.5) * spread * envelope;
    if (bundle.shake > 0.02) {
      value += Math.sin(u * 32 + this.clock * 9 + thread * 2.3) * 3.4 * bundle.shake * envelope;
    }
    return value;
  }

  private point(bundle: Bundle, thread: number, u: number): FlowPoint {
    const clamped = Math.max(0, Math.min(1, u));
    const at = clamped * SAMPLES;
    const i = Math.min(SAMPLES - 1, Math.floor(at));
    const k = at - i;
    const mix = (values: Float32Array) => values[i]! + (values[i + 1]! - values[i]!) * k;
    const away = this.offset(bundle, thread, clamped);
    return { x: mix(bundle.px) + mix(bundle.nx) * away, y: mix(bundle.py) + mix(bundle.ny) * away };
  }

  private readonly tick = (now: number) => {
    this.frame = requestAnimationFrame(this.tick);
    this.frames += 1;
    const seconds = Math.min((now - this.last) / 1000, 0.06);
    this.last = now;
    this.clock += seconds;
    this.advance(seconds);
    const before = performance.now();
    if (this.frames % (this.light ? 4 : 2) === 0) this.drawThreadLayer();
    this.drawLightLayer();
    this.cost = approach(this.cost, performance.now() - before, 0.05);
    if (this.cost > SLOW_FRAME_MS) this.light = true;
  };

  private advance(seconds: number) {
    const ease = 1 - Math.exp(-seconds * 2.6);
    for (const bundle of this.bundles.values()) {
      const { link } = bundle;
      this.settle(bundle, ease);
      bundle.age += seconds;
      if (bundle.age < REVEAL_SECONDS) continue;

      if (link.moving) {
        bundle.due += link.rate * seconds;
        while (bundle.due >= 1) {
          bundle.due -= 0.6 + Math.random() * 0.8;
          if (bundle.lights.length < 40) {
            bundle.lights.push({
              thread: Math.floor(Math.random() * THREADS),
              u: 0,
              failed: Math.random() < link.errorRatio,
            });
          }
        }
      }
      const step = ((120 + bundle.length * 0.12) / bundle.length) * seconds * bundle.motion;
      for (const entry of bundle.lights) entry.u += step;
      bundle.lights = bundle.motion < 0.03 ? [] : bundle.lights.filter((entry) => entry.u < 1);
    }
  }

  private settle(bundle: Bundle, ease: number) {
    const { link } = bundle;
    for (let i = 0; i < 3; i += 1) {
      bundle.fromColour[i] = approach(bundle.fromColour[i]!, COLOURS[link.fromTone][i]!, ease);
      bundle.toColour[i] = approach(bundle.toColour[i]!, COLOURS[link.toTone][i]!, ease);
    }
    bundle.shake = approach(bundle.shake, link.moving ? (SHAKE[link.toTone] ?? 0) : 0, ease);
    bundle.motion = approach(bundle.motion, link.moving ? 1 : 0, ease);
    const inFocus = this.focus === null || link.ends.includes(this.focus);
    bundle.presence = approach(bundle.presence, inFocus ? 1 : 0.22, Math.min(1, ease * 3));
  }

  /** One finished frame with no movement, for people who asked for less of it. */
  private still() {
    for (const bundle of this.bundles.values()) {
      this.settle(bundle, 1);
      if (!this.reduced) continue;
      bundle.age = REVEAL_SECONDS;
      // Same density of lights the moving version would show at any instant.
      const travel = bundle.length / (120 + bundle.length * 0.12);
      const count = bundle.link.moving ? Math.min(12, Math.round(bundle.link.rate * travel)) : 0;
      bundle.lights = Array.from({ length: count }, (_, index) => ({
        thread: (index * 7) % THREADS,
        u: (index + 0.5) / count,
        failed: (index + 0.5) / count < bundle.link.errorRatio,
      }));
    }
    this.drawThreadLayer();
    this.drawLightLayer();
  }

  private clear(context: CanvasRenderingContext2D, scene: FlowScene) {
    context.clearRect(0, 0, scene.width, scene.height);
    context.lineJoin = 'round';
    context.lineCap = 'round';
    context.globalCompositeOperation = 'lighter';
  }

  private drawThreadLayer() {
    if (!this.threads || !this.scene) return;
    this.clear(this.threads, this.scene);
    for (const bundle of this.bundles.values()) this.drawThreads(this.threads, bundle);
  }

  private drawLightLayer() {
    if (!this.lights || !this.scene) return;
    this.clear(this.lights, this.scene);
    for (const bundle of this.bundles.values()) this.drawLights(this.lights, bundle);
  }

  private drawThreads(context: CanvasRenderingContext2D, bundle: Bundle) {
    const linear = Math.max(0, Math.min(1, bundle.age / REVEAL_SECONDS));
    const reveal = 1 - (1 - linear) ** 3;
    if (reveal <= 0) return;
    const end = reveal * SAMPLES;
    const strength = bundle.presence * (0.55 + 0.45 * bundle.motion);

    // Two passes: a faint body, then every fourth thread brighter to give it grain.
    for (const bright of [false, true]) {
      const gradient = context.createLinearGradient(
        bundle.px[0]!, bundle.py[0]!, bundle.px[SAMPLES]!, bundle.py[SAMPLES]!,
      );
      const alpha = (bright ? 0.5 : 0.2) * strength;
      gradient.addColorStop(0, rgba(bundle.fromColour, bundle.link.looseStart ? 0 : alpha));
      gradient.addColorStop(0.3, rgba(bundle.fromColour, alpha));
      gradient.addColorStop(0.75, rgba(bundle.toColour, alpha));
      gradient.addColorStop(1, rgba(bundle.toColour, bundle.link.looseEnd ? 0 : alpha));
      context.strokeStyle = gradient;
      context.lineWidth = bright ? 1.1 : 0.9;
      context.beginPath();
      for (let thread = 0; thread < THREADS; thread += this.light ? 2 : 1) {
        if ((thread % 4 === 0) !== bright) continue;
        for (let i = 0; i <= end; i += 1) {
          const away = this.offset(bundle, thread, i / SAMPLES);
          const x = bundle.px[i]! + bundle.nx[i]! * away;
          const y = bundle.py[i]! + bundle.ny[i]! * away;
          if (i === 0) context.moveTo(x, y);
          else context.lineTo(x, y);
        }
      }
      context.stroke();
    }
  }

  private drawLights(context: CanvasRenderingContext2D, bundle: Bundle) {
    const tail = 58 / bundle.length;
    for (const entry of bundle.lights) {
      const fade = bundle.presence * Math.min(1, entry.u * 8, (1 - entry.u) * 8);
      if (fade <= 0.02) continue;
      const warn = bundle.link.toTone === 'warn' || bundle.link.toTone === 'crit';
      const colour = entry.failed ? COLOURS.crit : warn ? COLOURS.warn : COLOURS.ok;

      context.lineWidth = 1.7;
      let previous = this.point(bundle, entry.thread, entry.u - tail);
      for (let step = 1; step <= 5; step += 1) {
        const next = this.point(bundle, entry.thread, entry.u - tail * (1 - step / 5));
        context.strokeStyle = rgba(colour, fade * (step / 5) ** 2 * 0.85);
        context.beginPath();
        context.moveTo(previous.x, previous.y);
        context.lineTo(next.x, next.y);
        context.stroke();
        previous = next;
      }
      const size = entry.failed ? 24 : 17;
      context.globalAlpha = fade;
      const sprite = entry.failed ? this.failedSprite : warn ? this.warnSprite : this.goodSprite;
      context.drawImage(sprite, previous.x - size / 2, previous.y - size / 2, size, size);
      context.globalAlpha = 1;
    }
  }
}
