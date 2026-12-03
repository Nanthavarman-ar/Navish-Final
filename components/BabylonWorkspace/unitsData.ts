/**
 * Unit inventory types, INR formatting and the built-in sample inventory.
 *
 * The live inventory is admin-editable and persisted separately (see unitsConfig.ts);
 * everything here is either a type, a formatter, or the *sample* data an admin can load
 * to start from. Nothing in this file decides what the app shows - the config does.
 */

export interface UnitFocus {
  /** X offset, fraction of the model's width (-0.5 = left edge, 0.5 = right edge). */
  x: number;
  /** Y offset, fraction of the model's height (0 = middle of the model, 0.35 = top). */
  y: number;
  /** Z offset, fraction of the model's depth. */
  z: number;
  /** Camera orbit radius, as a fraction of the model's largest dimension. */
  zoom: number;
  alpha?: number;
  beta?: number;
}

export interface UnitInfo {
  id: string;
  /** The name/code the admin gave this unit - shown exactly as typed. */
  code: string;
  /** Floor level this unit belongs to (matches a FloorConfig.level). */
  floor: number;
  /** Which side of the building the unit faces. */
  faces: string;
  /** Storeys within the unit. */
  levels: number;
  /** Usable area, sq ft. */
  area: number;
  /** Asking price, in rupees. */
  price: number;
  bedrooms: number;
  status: 'available' | 'reserved' | 'sold';
  focus: UnitFocus;
}

/**
 * The camera framing the admin set for one floor ("Use view"). Stored per floor so
 * "Enter level" returns to the exact view they chose instead of a calculated guess.
 */
export interface FloorView {
  /** Where the camera stood - used by Walk/Fly, and as the fallback in any mode. */
  position: { x: number; y: number; z: number };
  /** Walk/Fly look direction (Euler). */
  rotation?: { x: number; y: number; z: number };
  /** Orbit look-at point, with the orbit angles and distance that framed it. */
  target?: { x: number; y: number; z: number };
  alpha?: number;
  beta?: number;
  radius?: number;
}

export interface FloorConfig {
  /** Numeric level - drives ordering and the camera height. */
  level: number;
  /** Exact label the admin typed (e.g. "Ground floor", "Sky residences"). */
  name: string;
  /**
   * World Y (metres) of this floor's own slab, captured by the admin from the camera. When
   * set, entering the level frames this exact height and the cutaway slices here - without
   * it the floor picker can only guess a storey from the model's total height, which is
   * wrong on any building whose floors are not evenly spaced (and on one merged mesh it
   * put the cut plane through a random slab, which read as the floor controls being
   * disconnected from the building).
   */
  height?: number;
  /** Camera framing captured with the same "Use view" press as `height`. */
  view?: FloorView;
}

// --- INR formatting -------------------------------------------------------
// Indian property prices are read in lakh/crore, so cards use those units while the
// detail card keeps the full grouped number for the actual figure.

export function formatPrice(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return 'Price on request';
  if (value >= 1_00_00_000) return `₹${trimZeros(value / 1_00_00_000)} Cr`;
  if (value >= 1_00_000) return `₹${trimZeros(value / 1_00_000)} L`;
  return `₹${Math.round(value).toLocaleString('en-IN')}`;
}

/** Full Indian-grouped amount, e.g. ₹1,89,00,000. */
export function formatPriceFull(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return 'Price on request';
  return `₹${Math.round(value).toLocaleString('en-IN')}`;
}

function trimZeros(n: number): string {
  return n.toFixed(2).replace(/\.00$/, '').replace(/0$/, '');
}

export const CONTACT_EMAIL = 'info@navishstudioarchitect.com';

export function enquiryMailto(unit: UnitInfo, projectName = 'Navish'): string {
  const subject = encodeURIComponent(`Enquiry: ${unit.code} (${unit.faces}, ${unit.area} sq ft)`);
  const body = encodeURIComponent(
    `Hello ${projectName},\n\nI would like to book a call about ${unit.code}.\n` +
    `Level ${unit.floor} · ${unit.faces} facing · ${unit.area} sq ft · ${unit.bedrooms} bed\n` +
    `Price: ${formatPriceFull(unit.price)}\n\nPreferred time:\n`
  );
  return `mailto:${CONTACT_EMAIL}?subject=${subject}&body=${body}`;
}

// --- Sample inventory -----------------------------------------------------
// Used by "Load sample units" in the admin editor, and as the out-of-the-box demo.

export const SAMPLE_UNITS: UnitInfo[] = [
  {
    id: 'a1', code: '249-A1', floor: 1, faces: 'Garden', levels: 1,
    area: 940, price: 12500000, bedrooms: 1, status: 'available',
    focus: { x: -0.3, y: -0.05, z: 0.28, zoom: 0.9, alpha: -Math.PI / 3 },
  },
  {
    id: 'a2', code: '249-A2', floor: 1, faces: 'Garden', levels: 2,
    area: 1380, price: 18900000, bedrooms: 2, status: 'available',
    focus: { x: -0.1, y: -0.05, z: 0.28, zoom: 0.85, alpha: -Math.PI / 3 },
  },
  {
    id: 'a3', code: '249-A3', floor: 1, faces: 'Pool', levels: 2,
    area: 1520, price: 21500000, bedrooms: 2, status: 'reserved',
    focus: { x: 0.12, y: -0.05, z: 0.28, zoom: 0.85, alpha: -Math.PI / 2.4 },
  },
  {
    id: 'a4', code: '249-A4', floor: 1, faces: 'Pool', levels: 1,
    area: 980, price: 13200000, bedrooms: 1, status: 'available',
    focus: { x: 0.32, y: -0.05, z: 0.28, zoom: 0.9, alpha: -Math.PI / 2 },
  },
  {
    id: 'a5', code: '249-A5', floor: 2, faces: 'Skyline', levels: 2,
    area: 1640, price: 24800000, bedrooms: 2, status: 'available',
    focus: { x: -0.3, y: 0.28, z: -0.26, zoom: 0.85, alpha: Math.PI / 3 },
  },
  {
    id: 'a6', code: '249-A6', floor: 2, faces: 'Skyline', levels: 2,
    area: 2380, price: 38200000, bedrooms: 3, status: 'available',
    focus: { x: -0.05, y: 0.28, z: -0.26, zoom: 0.8, alpha: Math.PI / 2.6 },
  },
  {
    id: 'a7', code: '249-A7', floor: 2, faces: 'River', levels: 2,
    area: 2460, price: 41500000, bedrooms: 3, status: 'sold',
    focus: { x: 0.16, y: 0.28, z: -0.26, zoom: 0.8, alpha: Math.PI / 2.2 },
  },
  {
    id: 'a8', code: '249-A8', floor: 2, faces: 'River', levels: 1,
    area: 1120, price: 16800000, bedrooms: 1, status: 'available',
    focus: { x: 0.34, y: 0.28, z: -0.26, zoom: 0.9, alpha: Math.PI / 2 },
  },
];

export const SAMPLE_FLOORS: FloorConfig[] = [
  { level: 1, name: 'Garden residences' },
  { level: 2, name: 'Sky residences' },
];

/**
 * Camera anchor for a unit the admin just created, so nobody has to place units in 3D
 * by hand: units are spread across the floor, floors stacked up the model's height.
 */
export function autoFocus(floor: number, indexInFloor: number, countInFloor: number, minFloor: number, maxFloor: number): UnitFocus {
  const spread = Math.max(countInFloor - 1, 1);
  const t = countInFloor > 1 ? indexInFloor / spread : 0.5;
  const x = -0.32 + t * 0.64;
  const range = Math.max(maxFloor - minFloor, 1);
  const y = minFloor === maxFloor ? 0 : -0.25 + ((floor - minFloor) / range) * 0.55;
  return {
    x,
    y,
    z: 0.26,
    zoom: 0.9,
    alpha: -Math.PI / 2.4,
  };
}
