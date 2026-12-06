/**
 * The Xaviour Orbit — THE animation engine for Xaviour's presence, ported
 * verbatim from the iOS Aura orb (prototypes/xaviour-compose-v5.html).
 *
 * There is exactly one implementation: every orb in the product (dock, Ask,
 * compose header, confirmations) is an instance of this, so the motion
 * language is identical everywhere. It is deliberately framework-free — a
 * canvas painter with a mood API — so React only owns mounting and state.
 *
 * Moods, and what each one MEANS in the product:
 *   idle    — nothing is happening; calm breathing ring, rare ambient pulse
 *   listen  — the user is typing/speaking; travelling wave absorbed inward
 *   think   — a server/model call is in flight; sweeping arcs with comet
 *             heads (this is what replaces every spinner)
 *   doubt   — Xaviour is asking something / awaiting confirmation; hesitant
 *             ring and the particles assemble into a "?" above the orb
 *   speak   — an answer or a draft is being revealed; petal harmonics with a
 *             per-word pulse (call `pulse = 1` per word)
 *
 * Particles need vertical headroom for the "?" glyph: give a glyph orb a
 * canvas about 3.2× the orb radius in height (see size()'s cyScale).
 */

export type OrbitMood = "idle" | "listen" | "think" | "doubt" | "speak";

/** Bloom colours — the orb's inner light. Shared with the iOS prototype. */
const BL = ["#5B7CFF", "#9B6BFF", "#64E8FF"] as const;

const TARGET_ENERGY: Record<OrbitMood, number> = {
  idle: 0.12,
  listen: 0.34,
  think: 0.2,
  doubt: 0.16,
  speak: 0.55,
};

interface Particle {
  a: number; r: number; sp: number;
  x: number; y: number; tx: number; ty: number;
  s: number; h: number; g: boolean; j: number;
}

export interface OrbitInstance {
  setMood(m: OrbitMood): void;
  /** Per-word/per-beat kick; the visuals smooth it into an envelope. */
  hit(v?: number): void;
  size(w: number, h: number, rScale?: number, cyScale?: number): void;
  frame(): void;
  readonly mood: OrbitMood;
}

export interface OrbitOptions {
  /** Free orbiters around the body. 0 for small chrome orbs. */
  particles?: number;
  /** Recruit particles into a "?" glyph while doubting. Needs headroom. */
  glyph?: boolean;
}

/** Sample the "?" glyph once, offscreen, into unit-space target points. */
function questionPoints(): { x: number; y: number }[] {
  const oc = document.createElement("canvas");
  oc.width = oc.height = 200;
  const q = oc.getContext("2d");
  if (!q) return [];
  q.font = "150px Georgia";
  q.textAlign = "center";
  q.textBaseline = "middle";
  q.fillText("?", 100, 105);
  const d = q.getImageData(0, 0, 200, 200).data;
  const pts: { x: number; y: number }[] = [];
  for (let y = 0; y < 200; y += 6) {
    for (let x = 0; x < 200; x += 6) {
      if (d[(y * 200 + x) * 4 + 3]! > 120) pts.push({ x: (x - 100) / 100, y: (y - 100) / 100 });
    }
  }
  return pts;
}

export function makeOrb(canvas: HTMLCanvasElement, opts: OrbitOptions = {}): OrbitInstance {
  const g = canvas.getContext("2d");
  if (!g) throw new Error("Orbit: 2D canvas context unavailable.");

  let W = 0, H = 0, CX = 0, CY = 0, R = 0;
  let t = Math.random() * 9;
  let mood: OrbitMood = "idle";
  let energy = 0, tE = TARGET_ENERGY.idle, pulse = 0, pulseS = 0;

  const parts: Particle[] = Array.from({ length: opts.particles ?? 0 }, (_, i) => ({
    a: Math.random() * 6.28,
    r: 1 + Math.random() * 0.9,
    sp: (0.2 + Math.random() * 0.8) * (Math.random() < 0.5 ? -1 : 1),
    x: 0, y: 0, tx: 0, ty: 0,
    s: 1 + Math.random() * 2,
    h: i % 3,
    g: false,
    j: Math.random() * 10,
  }));
  const qP = opts.glyph ? questionPoints() : [];

  const instance: OrbitInstance = {
    get mood() { return mood; },

    size(w, h, rs, cs) {
      const dp = Math.min(2, globalThis.devicePixelRatio || 1);
      W = w; H = h;
      canvas.width = w * dp;
      canvas.height = h * dp;
      g.setTransform(dp, 0, 0, dp, 0, 0);
      CX = w / 2;
      CY = h * (cs ?? 0.5);
      R = Math.min(w, h) * (rs ?? 0.3);
    },

    setMood(m) {
      mood = m;
      tE = TARGET_ENERGY[m];
      // Only "doubt" recruits particles into the glyph; everything else frees them.
      parts.forEach((p, i) => {
        p.g = m === "doubt" && i < Math.min(60, qP.length);
        if (p.g) { p.tx = qP[i]!.x; p.ty = qP[i]!.y; }
      });
    },

    hit(v = 1) { pulse = Math.max(pulse, v); },

    frame() {
      const c = g;
      t += 0.016;
      energy += (tE - energy) * 0.05;
      pulse *= 0.88;
      pulseS += (pulse - pulseS) * 0.12;
      if (mood === "speak" && Math.random() < 0.085) pulse = 0.8 + Math.random() * 0.5;
      if (mood === "idle" && Math.random() < 0.004) pulse = 0.5; // ambient sign of life
      c.clearRect(0, 0, W, H);

      const ox = CX, oy = CY + Math.sin(t * 0.8) * (R * 0.03), pS = pulseS;
      c.save();
      c.translate(ox, oy);
      c.lineCap = "round";
      const LC = ["rgba(74,102,240,.55)", "rgba(155,107,255,.3)", "rgba(100,232,255,.22)"];

      if (mood === "think") {
        // Orbital processing: three sweeping arcs with comet heads. No jitter.
        for (let j = 0; j < 3; j++) {
          const rr = R * 1.3 + j * R * 0.1;
          const dir = j % 2 ? -1 : 1;
          const st = t * (0.9 + j * 0.45) * dir + j * 2.2;
          const sp = (0.9 + 0.7 * Math.sin(t * 1.3 + j * 1.7)) * 1.57 + 0.4;
          c.beginPath();
          c.arc(0, 0, rr, st, st + sp * dir, dir < 0);
          c.strokeStyle = LC[j]!;
          c.lineWidth = j ? 1.3 : 2;
          c.stroke();
          const ha = st + sp * dir;
          c.fillStyle = BL[j]!;
          c.beginPath();
          c.arc(Math.cos(ha) * rr, Math.sin(ha) * rr, j ? 2 : 2.8, 0, 6.29);
          c.fill();
        }
      } else {
        const amp = R * (0.1 + energy * 0.45) + pS * R * 0.34;
        for (let l = 0; l < 3; l++) {
          c.beginPath();
          const lr = R * 1.32 + l * R * 0.08, la = amp * (1 - l * 0.28), ph = l * 1.1;
          for (let i = 0; i <= 120; i++) {
            const a = (i / 120) * 6.283;
            let n: number;
            if (mood === "speak") {
              n = (Math.sin(a * 3 + t * 1.6 + ph) * 0.45 + Math.sin(a * 5 - t * 2.1 + ph) * 0.35 + Math.sin(a * 2 + t * 1.1) * 0.2) * (0.35 + pS * 0.9);
            } else if (mood === "listen") {
              n = Math.sin(a * 8 - t * 5) * 0.5;
            } else if (mood === "doubt") {
              n = (Math.sin(i * 0.15 + t * 1.7) * 0.5 + Math.sin(i * 0.31 - t * 2.3) * 0.3) * (0.5 + 0.5 * Math.sin(a * 1.5 + t) * 0.4);
            } else {
              n = (Math.sin(i * 0.15 + t * 1.7) * 0.5 + Math.sin(i * 0.31 - t * 2.3) * 0.3) * 0.6;
            }
            const rr = lr + n * la;
            if (i) c.lineTo(Math.cos(a) * rr, Math.sin(a) * rr * 0.98);
            else c.moveTo(Math.cos(a) * rr, Math.sin(a) * rr * 0.98);
          }
          c.closePath();
          c.strokeStyle = LC[l]!;
          c.lineWidth = l ? 1 : 1.5;
          c.stroke();
        }
      }
      c.restore();

      // ── the body: squash-and-stretch sphere with drifting inner blooms ──
      c.save();
      c.translate(ox, oy);
      const sq = 1 + Math.sin(t * 1.6) * 0.02 + pS * 0.05;
      c.scale(sq, 1 / sq);
      const b = c.createRadialGradient(-R * 0.35, -R * 0.4, R * 0.1, 0, 0, R * 1.05);
      b.addColorStop(0, "#3A3F66");
      b.addColorStop(0.55, "#171A2E");
      b.addColorStop(1, "#0B0C18");
      c.fillStyle = b;
      c.beginPath();
      c.arc(0, 0, R, 0, 6.29);
      c.fill();
      c.save();
      c.beginPath();
      c.arc(0, 0, R, 0, 6.29);
      c.clip();
      c.globalCompositeOperation = "screen";
      for (let k = 0; k < 3; k++) {
        const bx = Math.cos(t * (0.5 + k * 0.23) + k * 2.1) * R * 0.45;
        const by = Math.sin(t * (0.4 + k * 0.31) + k) * R * 0.45;
        const br = R * (0.32 + 0.12 * Math.sin(t * 1.3 + k * 2)) * (1 + pS * 0.45);
        const gr = c.createRadialGradient(bx, by, 0, bx, by, br);
        gr.addColorStop(0, `${BL[k]}E6`);
        gr.addColorStop(1, `${BL[k]}00`);
        c.fillStyle = gr;
        c.beginPath();
        c.arc(bx, by, br, 0, 6.29);
        c.fill();
      }
      c.restore();
      const s2 = c.createRadialGradient(-R * 0.3, -R * 0.45, 0, -R * 0.3, -R * 0.45, R * 0.5);
      s2.addColorStop(0, "rgba(255,255,255,.35)");
      s2.addColorStop(1, "rgba(255,255,255,0)");
      c.fillStyle = s2;
      c.beginPath();
      c.arc(-R * 0.3, -R * 0.45, R * 0.5, 0, 6.29);
      c.fill();
      c.restore();

      // ── particles: free orbiters, or recruited into the "?" while doubting ──
      for (const p of parts) {
        let gx: number, gy: number;
        if (p.g) {
          gx = ox + p.tx * R * 0.7 + Math.sin(t * 3 + p.j) * 2;
          gy = oy - R * 1.45 + p.ty * R * 0.7 + Math.cos(t * 2.6 + p.j) * 2;
          p.x += (gx - p.x) * 0.07;
          p.y += (gy - p.y) * 0.07;
        } else {
          const th = mood === "think";
          p.a += p.sp * 0.008 * (1 + energy) * (th ? 3.2 : 1);
          const rr = th
            ? R * (1.5 + p.r * 0.18)
            : R * (1.15 + p.r * 0.5) + Math.sin(t * 1.4 + p.j) * R * 0.05 + pS * R * 0.12;
          gx = ox + Math.cos(p.a) * rr;
          gy = oy + Math.sin(p.a) * rr * 0.85;
          p.x += (gx - p.x) * 0.1;
          p.y += (gy - p.y) * 0.1;
        }
        c.fillStyle = BL[p.h]! + (p.g ? "F0" : "66");
        c.beginPath();
        c.arc(p.x, p.y, p.s * (p.g ? 1.3 : 1), 0, 6.29);
        c.fill();
      }
    },
  };

  instance.setMood("idle");
  return instance;
}
