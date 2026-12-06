/**
 * Plans for human-looking input: where the pointer goes and when, how keys are pressed. Pure
 * functions, so the input layer can play them through Windows messages or CDP, and tests can check
 * them. Times are milliseconds from the start of the plan; points are whatever unit the caller
 * passes in (the input layer uses screen pixels).
 */

export type Random = () => number;

export interface Point {
  x: number;
  y: number;
}

export interface TimedPoint extends Point {
  at: number;
}

export interface KeyStep {
  at: number;
  key: string;
  down: boolean;
}

const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));

function helpers(random: Random) {
  const rand = (a: number, b: number) => a + random() * (b - a);
  const gauss = () => Math.sqrt(-2 * Math.log(1 - random() * 0.999999)) * Math.cos(2 * Math.PI * random());
  const lognormal = (median: number, sigma: number) => median * Math.exp(sigma * gauss());
  return { rand, gauss, lognormal };
}

/*
 * movePlan is a port of SigmaDrift's motor_synergy::generate (https://github.com/ck0i/SigmaDrift),
 * with slower Fitts's-law constants and more frequent overshoot. SigmaDrift's licence:
 *
 *   MIT License. Copyright (c) 2026 Koi.
 *   Permission is hereby granted, free of charge, to any person obtaining a copy of this software
 *   and associated documentation files (the "Software"), to deal in the Software without
 *   restriction, including without limitation the rights to use, copy, modify, merge, publish,
 *   distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the
 *   Software is furnished to do so, subject to the following conditions: The above copyright notice
 *   and this permission notice shall be included in all copies or substantial portions of the
 *   Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND.
 */
const MOTION = {
  // Fitts's law, MT = a + b * log2(D / W + 1). SigmaDrift uses 50 + 150; a little slower here.
  fittsA: 80,
  fittsB: 160,
  undershootMin: 0.92,
  undershootMax: 0.97,
  peakTimeRatio: 0.35,
  primarySigmaMin: 0.18,
  primarySigmaMax: 0.28,
  overshootProb: 0.2,
  overshootMin: 1.02,
  overshootMax: 1.08,
  correctionSigmaMin: 0.12,
  correctionSigmaMax: 0.2,
  secondCorrectionProb: 0.25,
  curvatureScale: 0.025,
  // Ornstein-Uhlenbeck hand drift.
  ouTheta: 3.5,
  ouSigma: 1.2,
  // Physiological tremor, damped while the hand moves fast.
  tremorFreqMin: 8,
  tremorFreqMax: 12,
  tremorAmpMin: 0.15,
  tremorAmpMax: 0.55,
  // Signal-dependent noise: bigger commands, bigger noise.
  sdnK: 0.04,
  // Report intervals: gamma-distributed around 7.8 ms (a 128 Hz mouse that isn't perfectly even).
  sampleDtMean: 7.8,
  gammaShape: 3.5,
};

function erf(x: number): number {
  // Abramowitz and Stegun 7.1.26, accurate to about 1e-7.
  const sign = x < 0 ? -1 : 1;
  const a = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * a);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-a * a);
  return sign * y;
}

const lognormalCdf = (t: number, t0: number, mu: number, sigma: number) =>
  t <= t0 ? 0 : 0.5 * (1 + erf((Math.log(t - t0) - mu) / sigma / Math.SQRT2));

function lognormalPdf(t: number, t0: number, mu: number, sigma: number): number {
  if (t <= t0) return 0;
  const dt = t - t0;
  const z = (Math.log(dt) - mu) / sigma;
  return (1 / (sigma * Math.sqrt(2 * Math.PI) * dt)) * Math.exp(-0.5 * z * z);
}

/** Curvature peaks during acceleration: s^2 (1-s)^3, normalised to 1 at s = 0.4. */
const curvatureProfile = (s: number) => (s <= 0 || s >= 1 ? 0 : (s * s * (1 - s) ** 3) / (0.4 * 0.4 * 0.6 ** 3));

/** Up-and-down movements curve more than sideways ones (wrist and forearm geometry). */
const directionFactor = (angle: number) => 0.5 + 0.8 * Math.abs(Math.sin(angle)) - 0.15 * Math.abs(Math.cos(angle));

/** Marsaglia-Tsang gamma sampler (shape >= 1). */
function gammaSample(shape: number, scale: number, random: Random, gauss: () => number): number {
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x: number;
    let v: number;
    do {
      x = gauss();
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = random();
    if (u < 1 - 0.0331 * x ** 4 || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v * scale;
  }
}

/**
 * The points a person's pointer passes through going from `from` to `to`, aiming at a target
 * `targetSize` across. A ballistic sigma-lognormal stroke (bell-shaped speed, Fitts's-law
 * duration) that lands a little short or, one time in five, a little past, then one or two
 * corrective sub-movements; with hand drift, speed-damped tremor, signal-dependent noise and uneven
 * report intervals. Points are whole pixels, only where the pointer actually moved, and the last is
 * exactly `to`.
 */
export function movePlan(from: Point, to: Point, { targetSize = 40, random = Math.random as Random } = {}): TimedPoint[] {
  const { rand, gauss } = helpers(random);
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);
  if (distance < 1) return [];
  const tx = dx / distance;
  const ty = dy / distance;
  const nx = -ty;
  const ny = tx;

  const id = Math.log2(distance / Math.max(targetSize, 4) + 1);
  const mt = Math.max(120, (MOTION.fittsA + MOTION.fittsB * id) * Math.exp(0.08 * gauss()));

  const overshoot = random() < MOTION.overshootProb;
  const reach = overshoot ? rand(MOTION.overshootMin, MOTION.overshootMax) : rand(MOTION.undershootMin, MOTION.undershootMax);
  const primaryD = distance * reach;
  const primarySigma = rand(MOTION.primarySigmaMin, MOTION.primarySigmaMax);
  // mode = exp(mu - sigma^2), so the speed peaks at peakT.
  const peakT = mt * rand(MOTION.peakTimeRatio - 0.03, MOTION.peakTimeRatio + 0.03);
  const primaryMu = Math.log(peakT) + primarySigma ** 2;

  const corrections: { d: number; t0: number; mu: number; sigma: number; dirX: number; dirY: number }[] = [];
  const remaining = distance - primaryD;
  if (Math.abs(remaining) > 0.5) {
    const dir = remaining > 0 ? 1 : -1;
    const cD = Math.abs(remaining) * rand(0.88, 1.02);
    const cS = rand(MOTION.correctionSigmaMin, MOTION.correctionSigmaMax);
    const cPeak = mt * rand(0.12, 0.18);
    corrections.push({ d: cD, t0: mt * rand(0.55, 0.68), mu: Math.log(cPeak) + cS * cS, sigma: cS, dirX: tx * dir, dirY: ty * dir });
    const left = remaining - cD * dir;
    if (Math.abs(left) > 0.3 && random() < MOTION.secondCorrectionProb) {
      const d2 = left > 0 ? 1 : -1;
      const cS2 = rand(0.1, 0.16);
      const cP2 = mt * rand(0.08, 0.12);
      corrections.push({ d: Math.abs(left) * rand(0.85, 1.05), t0: mt * rand(0.78, 0.88), mu: Math.log(cP2) + cS2 * cS2, sigma: cS2, dirX: tx * d2, dirY: ty * d2 });
    }
  }

  const curvAmp = distance * MOTION.curvatureScale * directionFactor(Math.atan2(dy, dx)) * gauss();
  const tremorFreq = rand(MOTION.tremorFreqMin, MOTION.tremorFreqMax);
  const tremorAmp = rand(MOTION.tremorAmpMin, MOTION.tremorAmpMax);
  const phaseX = rand(0, 2 * Math.PI);
  const phaseY = rand(0, 2 * Math.PI);
  let ouX = 0;
  let ouY = 0;

  const totalT = mt * 1.15;
  const gammaScale = MOTION.sampleDtMean / MOTION.gammaShape;
  const points: TimedPoint[] = [];
  let last = { x: Math.round(from.x), y: Math.round(from.y) };
  let previousT = 0;
  for (let t = 0; t < totalT; ) {
    t += clamp(gammaSample(MOTION.gammaShape, gammaScale, random, gauss), 2, 25);
    const dtS = (t - previousT) / 1000;
    previousT = t;

    const s = lognormalCdf(t, 0, primaryMu, primarySigma);
    let bx = from.x + tx * primaryD * s + nx * curvAmp * curvatureProfile(s);
    let by = from.y + ty * primaryD * s + ny * curvAmp * curvatureProfile(s);
    let speed = primaryD * lognormalPdf(t, 0, primaryMu, primarySigma);
    for (const c of corrections) {
      const cs = lognormalCdf(t, c.t0, c.mu, c.sigma);
      bx += c.dirX * c.d * cs;
      by += c.dirY * c.d * cs;
      speed += c.d * lognormalPdf(t, c.t0, c.mu, c.sigma);
    }
    ouX += -MOTION.ouTheta * ouX * dtS + MOTION.ouSigma * Math.sqrt(dtS) * gauss();
    ouY += -MOTION.ouTheta * ouY * dtS + MOTION.ouSigma * Math.sqrt(dtS) * gauss();
    const tremorGain = tremorAmp / (1 + speed * 0.3);
    const tremX = tremorGain * Math.sin(2 * Math.PI * tremorFreq * (t / 1000) + phaseX);
    const tremY = tremorGain * Math.sin(2 * Math.PI * tremorFreq * (t / 1000) + phaseY);
    const point = {
      x: Math.round(bx + ouX + tremX + MOTION.sdnK * speed * gauss()),
      y: Math.round(by + ouY + tremY + MOTION.sdnK * speed * gauss()),
    };
    // A mouse only reports when it has actually moved.
    if (point.x !== last.x || point.y !== last.y) {
      points.push({ ...point, at: Math.round(t * 10) / 10 });
      last = point;
    }
  }
  // Settle onto the exact target: the last few pixels of drift are taken up in a report or two.
  const end = { x: Math.round(to.x), y: Math.round(to.y) };
  let t = points.length ? points[points.length - 1].at : 0;
  while (last.x !== end.x || last.y !== end.y) {
    t += clamp(gammaSample(MOTION.gammaShape, gammaScale, random, gauss), 4, 25);
    const step = { x: last.x + clamp(end.x - last.x, -3, 3), y: last.y + clamp(end.y - last.y, -3, 3) };
    points.push({ ...step, at: Math.round(t * 10) / 10 });
    last = step;
  }
  return points;
}

/** A point inside a box, near its middle, the way people aim. */
export function aimAt(box: { x: number; y: number; width: number; height: number }, random: Random = Math.random): Point {
  const { gauss } = helpers(random);
  return {
    x: box.x + box.width / 2 + clamp(gauss() * box.width * 0.15, -box.width * 0.4, box.width * 0.4),
    y: box.y + box.height / 2 + clamp(gauss() * box.height * 0.15, -box.height * 0.35, box.height * 0.35),
  };
}

/**
 * The pause between arriving on a target and pressing (people check they're in the right place)
 * and how long the button stays down.
 */
export function clickTiming(random: Random = Math.random): { before: number; hold: number } {
  const { lognormal } = helpers(random);
  return { before: clamp(lognormal(230, 0.45), 110, 900), hold: clamp(lognormal(85, 0.3), 40, 250) };
}

const SHIFTED = new Set('~!@#$%^&*()_+{}|:"<>?'.split(""));

/** Neighbouring keys on a QWERTY keyboard, for slips of the finger. */
const NEIGHBOURS: Record<string, string> = {
  q: "wa", w: "qes", e: "wrd", r: "etf", t: "ryg", y: "tuh", u: "yij", i: "uok", o: "ipl", p: "o",
  a: "qsz", s: "awdx", d: "sefc", f: "drgv", g: "fthb", h: "gyjn", j: "hukm", k: "jil", l: "ko",
  z: "asx", x: "zsdc", c: "xdfv", v: "cfgb", b: "vghn", n: "bhjm", m: "njk",
};

/** A typo once in a while: about one letter in 35, never two within ten letters. */
const TYPO_RATE = 1 / 35;

/**
 * Key presses for `text` with a person's rhythm: uneven gaps, longer after words and punctuation,
 * the odd pause to think, and Shift held for capitals and symbols. With `typos`, now and then a
 * neighbouring key is hit instead, noticed straight away or a letter later, and put right with
 * Backspace; the text that ends up typed is still exactly `text`. Sorted by time.
 */
export function typePlan(
  text: string,
  { wpm, typos = false, random = Math.random as Random }: { wpm?: number; typos?: boolean; random?: Random } = {},
): KeyStep[] {
  const { rand, lognormal } = helpers(random);
  const median = 60000 / ((wpm ?? rand(45, 75)) * 5);
  const steps: KeyStep[] = [];
  let t = 0;
  const press = (ch: string, gapScale = 1) => {
    const key = ch === "\n" ? "Enter" : ch;
    const shift = /[A-Z]/.test(ch) || SHIFTED.has(ch);
    const hold = clamp(lognormal(80, 0.35), 35, 220);
    if (shift) {
      steps.push({ at: t, key: "Shift", down: true });
      t += rand(30, 90);
    }
    steps.push({ at: t, key, down: true }, { at: t + hold, key, down: false });
    if (shift) steps.push({ at: t + hold + rand(10, 50), key: "Shift", down: false });
    let gap = lognormal(median, 0.45) * gapScale;
    if (ch === " ") gap *= rand(1.1, 1.8);
    if (/[.,!?]/.test(ch)) gap *= rand(1.5, 2.5);
    if (random() < 0.04) gap += rand(250, 900);
    // After a shifted key, wait for Shift to come up so the next key isn't a capital.
    t += shift ? Math.max(gap, hold + 60) : gap;
  };
  const chars = [...text];
  let sinceTypo = 10;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const slip = NEIGHBOURS[ch.toLowerCase()];
    if (typos && slip && sinceTypo >= 10 && random() < TYPO_RATE) {
      const wrong = slip[Math.floor(random() * slip.length)];
      press(ch === ch.toUpperCase() ? wrong.toUpperCase() : wrong);
      // Sometimes the next letter is already on its way before the slip is noticed.
      const next = chars[i + 1];
      const late = next !== undefined && /[a-z]/i.test(next) && random() < 0.3;
      if (late) press(next);
      t += rand(150, 450);
      for (let b = 0; b < (late ? 2 : 1); b++) press("Backspace", 0.6);
      t += rand(60, 200);
      press(ch);
      if (late) {
        press(next);
        i++;
      }
      sinceTypo = 0;
      continue;
    }
    press(ch);
    sinceTypo++;
  }
  return steps.sort((a, b) => a.at - b.at);
}

/** Wheel notches (120 each, negative scrolls down) in bursts, like a finger flicking a wheel. */
export function wheelPlan(deltaY: number, random: Random = Math.random): { at: number; delta: number }[] {
  const { rand } = helpers(random);
  const notches = Math.max(1, Math.round(Math.abs(deltaY) / 100));
  const delta = deltaY > 0 ? -120 : 120;
  const steps: { at: number; delta: number }[] = [];
  let t = 0;
  let left = notches;
  while (left > 0) {
    const burst = Math.min(left, Math.round(rand(2, 7)));
    for (let i = 0; i < burst; i++, left--) {
      steps.push({ at: t, delta });
      t += rand(18, 70);
    }
    t += rand(150, 600);
  }
  return steps;
}
