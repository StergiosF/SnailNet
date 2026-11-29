// Steadies the live stats for the eye. The service reports four times a
// second, and real traffic comes in bursts: an app moves 9 Mbps, then
// nothing for a quarter second, then 8 again — or a light app gets a
// little internet, pauses for a few seconds, and gets a little again.
// Shown raw (or with one cutoff), rows blink on and off, numbers jump and
// the order reshuffles on every tick.
//
// Each app, site and slice gets:
// - an exponential average (TAU_MS) that smooths new arrivals from 0 on
//   live ticks so single-tick background pings don't flash onto the UI;
// - Schmitt-trigger hysteresis: entering `live` requires `ema >= QUIET`,
//   while staying `live` only needs any burst `>= KEEP_BPS` within
//   `LIVE_HOLD_MS`, so intermittent apps stay rock-steady across pauses;
// - a two-phase hold: `live` for `LIVE_HOLD_MS`, then `held` until
//   `HOLD_MS` for the calm idle footer. Pure apart from its memory, so
//   it's tested.

import type { ClassTick, DirStats, FamilyTick, SiteTick, StatsTick } from "./types";

/** How quickly the smoothed rate follows the real one (ms). */
export const TAU_MS = 1_500;
/** How long an active app stays listed across pauses between bursts (ms). */
export const LIVE_HOLD_MS = 12_000;
/** How long a quiet app stays remembered in the idle tail (ms). */
export const HOLD_MS = 20_000;
/** Below this a rate counts as quiet (ledger.ts QUIET_BPS). */
const QUIET = 50_000;
/** Once live, any raw traffic at or above this (10 kbps) refreshes the hold. */
export const KEEP_BPS = 10_000;
/** Below this sub-threshold EMA, an inactive entry can be forgotten. */
const WARM_BPS = 1_000;

interface Memory<T> {
  last: T;
  ema: number;
  /** Last time it entered (>= QUIET) or saw traffic (>= KEEP_BPS) while live. */
  active: number;
  /** Second smoothed field (a family's unidentified rate). */
  ema2: number;
}

class Track<T> {
  #m = new Map<string, Memory<T>>();

  /** Smooth `items` (this tick's) against memory; returns what to show. */
  step(
    items: T[],
    key: (x: T) => string,
    bps: (x: T) => number,
    put: (x: T, bps: number, live: boolean, held: boolean, second: number) => T,
    now: number,
    a: number,
    second: (x: T) => number = () => 0,
  ): T[] {
    const seen = new Set<string>();
    for (const x of items) {
      const k = key(x);
      seen.add(k);
      const raw = bps(x);
      const raw2 = second(x);
      const m = this.#m.get(k);
      if (!m) {
        // On live ticks (a < 1), smooth in from 0 so a single tiny burst
        // doesn't pop onto the UI; on the first tick or after a long gap
        // (a === 1), take the tick as it is.
        const ema = a * raw;
        const ema2 = a * raw2;
        this.#m.set(k, { last: x, ema, ema2, active: ema >= QUIET ? now : -Infinity });
        continue;
      }
      const wasLive = now - m.active < LIVE_HOLD_MS;
      m.last = x;
      m.ema += a * (raw - m.ema);
      m.ema2 += a * (raw2 - m.ema2);
      if (m.ema >= QUIET || (wasLive && raw >= KEEP_BPS)) m.active = now;
    }
    for (const [k, m] of this.#m) {
      if (seen.has(k)) continue;
      m.ema += a * (0 - m.ema);
      m.ema2 += a * (0 - m.ema2);
    }
    const out: T[] = [];
    for (const [k, m] of this.#m) {
      const live = now - m.active < LIVE_HOLD_MS;
      const held = !live && now - m.active < HOLD_MS;
      if (!seen.has(k) && !live && !held && m.ema < WARM_BPS) {
        this.#m.delete(k);
        continue;
      }
      out.push(put(m.last, Math.max(0, m.ema), live, held && m.ema < QUIET, Math.max(0, m.ema2)));
    }
    return out;
  }
}

class SteadyDir {
  #families = new Track<FamilyTick>();
  #sites = new Track<SiteTick>();
  #classes = new Track<ClassTick>();

  step(dir: DirStats, now: number, a: number): DirStats {
    return {
      shaped_bps: dir.shaped_bps,
      families: this.#families
        .step(
          dir.families,
          (f) => f.family,
          (f) => f.bps,
          (f, bps, live, held, unidentified) => ({ ...f, bps, unidentified_bps: unidentified, live, held }),
          now,
          a,
          (f) => f.unidentified_bps,
        )
        .sort((x, y) => y.bps - x.bps),
      sites: this.#sites.step(
        dir.sites,
        (s) => `${s.family}\u0000${s.site}`,
        (s) => s.bps,
        (s, bps) => ({ ...s, bps }),
        now,
        a,
      ),
      classes: this.#classes.step(
        dir.classes,
        (c) => c.name.toLowerCase(),
        (c) => c.bps,
        (c, bps, live, held) => ({ ...c, bps, live, held }),
        now,
        a,
      ),
    };
  }
}

/** Feed it every tick; it hands back the same tick, steadied. */
export class Steady {
  #down = new SteadyDir();
  #up = new SteadyDir();
  #last: number | null = null;

  step(tick: StatsTick): StatsTick {
    const now = tick.t_ms;
    // The service restarted and its clock began again: start fresh.
    if (this.#last !== null && now < this.#last) this.reset();
    const dt = this.#last === null ? 0 : now - this.#last;
    this.#last = now;
    // The first tick, or one after a long gap, is taken as it is.
    const a = dt === 0 || dt > HOLD_MS ? 1 : 1 - Math.exp(-dt / TAU_MS);
    return {
      ...tick,
      down: tick.down ? this.#down.step(tick.down, now, a) : null,
      up: tick.up ? this.#up.step(tick.up, now, a) : null,
    };
  }

  /** Forget everything (the link to the service dropped). */
  reset(): void {
    this.#down = new SteadyDir();
    this.#up = new SteadyDir();
    this.#last = null;
  }
}
