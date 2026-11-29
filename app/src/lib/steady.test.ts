import { describe, expect, it } from "vitest";
import { ledger, top } from "./ledger";
import { idle, users } from "./modes";
import { HOLD_MS, KEEP_BPS, LIVE_HOLD_MS, Steady } from "./steady";
import type { DirStats, StatsTick } from "./types";

function tick(t_ms: number, apps: Record<string, number>): StatsTick {
  const families = Object.entries(apps).map(([family, bps]) => ({ family, name: family, bps, unidentified_bps: 0 }));
  const down: DirStats = {
    shaped_bps: 20_000_000,
    classes: [{ name: "Everything else", bps: families.reduce((s, f) => s + f.bps, 0), drops: 0, queued_bytes: 0 }],
    families,
    sites: [],
  };
  return { t_ms, state: { kind: "running" } as unknown as StatsTick["state"], down, up: null, names: null };
}

const members = (t: StatsTick) => ledger([], t.down, (x) => x.id).slices.at(-1)?.members.map((m) => m.name) ?? [];
const shownUsers = (t: StatsTick) => users(ledger([], t.down, (x) => x.id), null, (x) => x.id).map((u) => u.name);
const shownIdle = (t: StatsTick) => idle(ledger([], t.down, (x) => x.id)).map((u) => u.name);

describe("steady", () => {
  it("takes the first tick as it is", () => {
    const s = new Steady();
    const out = s.step(tick(0, { brave: 8_000_000 }));
    expect(out.down?.families[0]?.bps).toBe(8_000_000);
  });

  it("keeps a bursty app listed between bursts", () => {
    const s = new Steady();
    s.step(tick(0, { brave: 8_000_000, bun: 100_000 }));
    // A quarter second of nothing: the service leaves both out.
    const gap = s.step(tick(250, {}));
    expect(members(gap)).toEqual(["brave", "bun"]);
    expect(gap.down?.families.find((f) => f.family === "brave")?.bps).toBeGreaterThan(6_000_000);
  });

  it("keeps a light intermittent app steady on the UI across pauses without flickering", () => {
    const s = new Steady();
    s.step(tick(0, { discord: 120_000 }));
    // Alternates: 4 seconds of silence, then a small burst (even < 50 kbps),
    // repeated. Without live-hold hysteresis, ema drops below 50 kbps in ~1.5 s
    // and the app blinks off and on repeatedly.
    for (let t = 250; t <= 20_000; t += 250) {
      const burst: Record<string, number> = t % 4_000 === 0 ? { discord: 25_000 } : {};
      const out = s.step(tick(t, burst));
      expect(shownUsers(out)).toEqual(["discord"]);
      expect(top(ledger([], out.down, (x) => x.id))).toBe("discord");
      expect(shownIdle(out)).toEqual([]);
    }
  });

  it("ignores a single-tick background blip on live ticks", () => {
    const s = new Steady();
    s.step(tick(0, {}));
    // One tiny 250 ms ping of 80 kbps, then nothing: should never flash onto the UI.
    const blip = s.step(tick(250, { updater: 80_000 }));
    expect(shownUsers(blip)).toEqual([]);
    const after = s.step(tick(500, {}));
    expect(shownUsers(after)).toEqual([]);
  });

  it("moves to idle after LIVE_HOLD_MS of silence and requires real traffic to return", () => {
    const s = new Steady();
    s.step(tick(0, { bun: 100_000 }));
    let out = s.step(tick(250, {}));
    // Still listed as an active user right before LIVE_HOLD_MS.
    for (let t = 500; t < LIVE_HOLD_MS; t += 250) out = s.step(tick(t, {}));
    expect(shownUsers(out)).toEqual(["bun"]);
    expect(shownIdle(out)).toEqual([]);

    // At LIVE_HOLD_MS: cleanly moves to the idle footer.
    out = s.step(tick(LIVE_HOLD_MS, {}));
    expect(shownUsers(out)).toEqual([]);
    expect(shownIdle(out)).toEqual(["bun"]);

    // While idle, a tiny KEEP_BPS ping does not bounce it back into active users.
    out = s.step(tick(LIVE_HOLD_MS + 250, { bun: KEEP_BPS }));
    expect(shownUsers(out)).toEqual([]);
    expect(shownIdle(out)).toEqual(["bun"]);

    // After HOLD_MS total silence, forgotten completely.
    for (let t = LIVE_HOLD_MS + 500; t <= HOLD_MS + 500; t += 250) out = s.step(tick(t, {}));
    expect(members(out)).toEqual([]);
    expect(shownIdle(out)).toEqual([]);
  });

  it("lets an app go after it stays quiet", () => {
    const s = new Steady();
    s.step(tick(0, { bun: 100_000 }));
    let out = s.step(tick(250, {}));
    for (let t = 500; t <= HOLD_MS + 500; t += 250) out = s.step(tick(t, {}));
    expect(members(out)).toEqual([]);
  });

  it("smooths a jumpy rate", () => {
    const s = new Steady();
    s.step(tick(0, { brave: 8_000_000 }));
    const out = s.step(tick(250, { brave: 100_000 }));
    const bps = out.down?.families[0]?.bps ?? 0;
    expect(bps).toBeGreaterThan(6_000_000);
    expect(bps).toBeLessThan(8_000_000);
  });

  it("keeps the busiest first", () => {
    const s = new Steady();
    s.step(tick(0, { a: 1_000_000, b: 5_000_000 }));
    const out = s.step(tick(250, { a: 2_000_000, b: 4_000_000 }));
    expect(out.down?.families.map((f) => f.family)).toEqual(["b", "a"]);
  });

  it("starts over after reset or backwards clock", () => {
    const s = new Steady();
    s.step(tick(10_000, { brave: 8_000_000 }));
    // Service restart: t_ms jumps backwards.
    const restarted = s.step(tick(250, {}));
    expect(restarted.down?.families).toEqual([]);

    s.step(tick(500, { brave: 8_000_000 }));
    s.reset();
    const out = s.step(tick(750, {}));
    expect(out.down?.families).toEqual([]);
  });
});
