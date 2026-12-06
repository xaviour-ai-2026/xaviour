/**
 * Xaviour design tokens — TypeScript mirror of tokens.css.
 * Source of truth: design-reference/xaviour-final-lock.html (:root block).
 */
export const colors = {
  page: "#dfe3df",
  app: "#f7f8f5",
  paper: "#ffffff",
  paper2: "#fbfcfa",
  ink: "#0e1014",
  ink2: "#30343b",
  muted: "#70757e",
  faint: "#a3a8b0",
  line: "rgba(14,16,20,.075)",
  line2: "rgba(14,16,20,.125)",
  blue: "#1265f2",
  blueDark: "#084ec7",
  blueSoft: "rgba(18,101,242,.085)",
  green: "#12855d",
  greenSoft: "rgba(18,133,93,.09)",
  amber: "#b8730b",
  amberSoft: "rgba(184,115,11,.10)",
  red: "#ca4c4c",
  redSoft: "rgba(202,76,76,.095)",
  violet: "#7156d8",
  violetSoft: "rgba(113,86,216,.09)",
} as const;

export const shadows = {
  app: "0 45px 120px rgba(27,31,37,.20), 0 12px 36px rgba(27,31,37,.09)",
  card: "0 35px 95px rgba(25,29,35,.12), 0 5px 16px rgba(25,29,35,.055)",
  float: "0 34px 100px rgba(22,25,31,.21), 0 7px 24px rgba(22,25,31,.08)",
} as const;

export const motion = {
  /** The signature spring easing used across the whole product. */
  spring: "cubic-bezier(.2,.84,.2,1)",
} as const;

export const fonts = {
  sans: `-apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", Inter, "Segoe UI", sans-serif`,
} as const;

/**
 * Chrome scale: dimensions/type interpolate from the design-lock size at
 * 1280px viewport to ~+25-30% at 2560px. Values mirror tokens.css; consume
 * via the CSS variables. Hairlines, borders, shadows do not scale.
 */
export const chromeScale = {
  topbarHeight: "var(--chrome-topbar-h)",
  mark: "var(--chrome-mark)",
  icon: "var(--chrome-icon)",
  brandFont: "var(--chrome-brand-font)",
  brandSub: "var(--chrome-brand-sub)",
  navFont: "var(--chrome-nav-font)",
  navButtonHeight: "var(--chrome-nav-btn-h)",
  navPadX: "var(--chrome-nav-pad-x)",
  badge: "var(--chrome-badge)",
  badgeFont: "var(--chrome-badge-font)",
  chipHeight: "var(--chrome-chip-h)",
  chipFont: "var(--chrome-chip-font)",
  chipSub: "var(--chrome-chip-sub)",
  edgeTabWidth: "var(--chrome-edge-tab-w)",
  edgeTabHeight: "var(--chrome-edge-tab-h)",
  liveButton: "var(--chrome-live-btn)",
  flyoutWidth: "var(--chrome-flyout-w)",
  drawerWidth: "var(--chrome-drawer-w)",
  stageMaxWidth: "var(--stage-max-w)",
} as const;

/** Viewport-height-aware vertical rhythm (Loop 6.1). Consume via CSS vars. */
export const rhythm = {
  heroType: "var(--type-hero)",
  stagePaddingTop: "var(--rhythm-stage-pt)",
  stagePaddingBottom: "var(--rhythm-stage-pb)",
  heroMarginBottom: "var(--rhythm-hero-mb)",
  heroCopyMarginTop: "var(--rhythm-hero-copy-mt)",
  cardPaddingTop: "var(--rhythm-card-pt)",
  cardPaddingBottom: "var(--rhythm-card-pb)",
  blockGap: "var(--rhythm-block-gap)",
} as const;

export type ColorToken = keyof typeof colors;
export type ShadowToken = keyof typeof shadows;
