// What the studio sells, in one place. Prices are INR, exclusive of GST - change the
// numbers here and the pricing page, the contact-form prefill and the admin enquiry
// all follow.
//
// Taking money: create one payment link per package (Razorpay, Instamojo, a UPI
// collection link - anything that gives you an https URL). Add it in the admin dashboard
// (Settings -> Packages), which stores it with the prices, or put it in the matching
// VITE_PAY_LINK_* variable in .env. Until a link is set the page shows "Book this
// package", which opens the enquiry form, so the page never offers a checkout that
// cannot accept a payment.
//
// The numbers below are the shipped defaults. The admin can override name, price,
// tagline, delivery and payment link for each package without a code change - see
// applyPricingOverrides/usePackages.

export interface Package {
  id: string;
  name: string;
  price: number;
  tagline: string;
  bestFor: string;
  features: string[];
  delivery: string;
  featured?: boolean;
  payLinkEnv: string;
  /** Payment link saved from the admin dashboard; wins over the VITE_PAY_LINK_* value. */
  payLink?: string;
}

/** What the admin can change per package (stored with the admin settings). */
export interface PackageOverride {
  name?: string;
  price?: number | string;
  tagline?: string;
  delivery?: string;
  payLink?: string;
}

export type PackageOverrides = Record<string, PackageOverride>;

export const PACKAGES: Package[] = [
  {
    id: 'walkthrough',
    name: 'Walkthrough',
    price: 24999,
    tagline: 'A single building, presented properly. For a home, a clinic or one show flat.',
    bestFor: 'One home or one show unit',
    features: [
      '1 model, up to 3 floors',
      'Units and floor selector set by us',
      'One password-protected client link',
      'Phone, tablet and desktop views',
      '60 days of hosting',
      '1 revision round',
    ],
    delivery: '5–7 working days',
    payLinkEnv: 'VITE_PAY_LINK_WALKTHROUGH',
  },
  {
    id: 'studio',
    name: 'Studio',
    price: 59999,
    tagline: 'The full client presentation. Most studios start here.',
    bestFor: 'Apartments and small developments',
    features: [
      'Up to 3 models, up to 10 floors',
      'Everything in Walkthrough',
      'One private link per client, unlimited clients',
      'Material and finish options',
      'Measure tool and guided tour',
      '6 months of hosting',
      '2 revision rounds',
    ],
    delivery: '7–10 working days',
    featured: true,
    payLinkEnv: 'VITE_PAY_LINK_STUDIO',
  },
  {
    id: 'signature',
    name: 'Signature',
    price: 149999,
    tagline: 'Interior and exterior together, reviewed in VR before it is built.',
    bestFor: 'Large homes and developer projects',
    features: [
      'Unlimited models and floors',
      'Everything in Studio',
      'Interior and exterior detailing',
      'VR review session with your team',
      'Your logo and colours on the client page',
      '12 months of hosting and priority support',
      '3 revision rounds',
    ],
    delivery: '3–4 weeks',
    payLinkEnv: 'VITE_PAY_LINK_SIGNATURE',
  },
];

export const GST_NOTE = 'Prices exclusive of GST. 50% advance to begin, balance before handover.';

export const formatINR = (amount: number) => `₹${amount.toLocaleString('en-IN')}`;

/** The payment link for a package, or null when it has not been configured yet. */
export const paymentLinkFor = (pkg: Package): string | null => {
  const saved = (pkg.payLink || '').trim();
  if (/^https?:\/\//i.test(saved)) return saved;
  const env = import.meta.env as unknown as Record<string, string | undefined>;
  const raw = (env[pkg.payLinkEnv] || '').trim();
  return /^https?:\/\//i.test(raw) ? raw : null;
};

/**
 * Applies the admin's saved edits on top of the shipped defaults. Tolerant of missing or
 * malformed fields: anything the admin did not set keeps its default, so a half-filled
 * settings blob can never blank the pricing page.
 */
export function applyPricingOverrides(base: Package[], overrides: unknown): Package[] {
  if (!overrides || typeof overrides !== 'object') return base;
  const map = overrides as Record<string, PackageOverride>;
  return base.map((pkg) => {
    const saved = map[pkg.id];
    if (!saved || typeof saved !== 'object') return pkg;
    const price = typeof saved.price === 'number' ? saved.price : Number(saved.price);
    const name = typeof saved.name === 'string' ? saved.name.trim() : '';
    const tagline = typeof saved.tagline === 'string' ? saved.tagline.trim() : '';
    const delivery = typeof saved.delivery === 'string' ? saved.delivery.trim() : '';
    const payLink = typeof saved.payLink === 'string' ? saved.payLink.trim() : '';
    return {
      ...pkg,
      ...(name ? { name } : {}),
      ...(Number.isFinite(price) && price > 0 ? { price } : {}),
      ...(tagline ? { tagline } : {}),
      ...(delivery ? { delivery } : {}),
      ...(payLink ? { payLink } : {}),
    };
  });
}

// Last good copy of the admin's pricing, so the page paints with real prices instantly
// and still works offline / when the backend is briefly unreachable.
export const PRICING_CACHE_KEY = 'naviz.site.pricing.v1';

export function readCachedPricing(): PackageOverrides | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(PRICING_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as PackageOverrides) : null;
  } catch {
    return null;
  }
}

export function writeCachedPricing(overrides: PackageOverrides | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (!overrides) window.localStorage.removeItem(PRICING_CACHE_KEY);
    else window.localStorage.setItem(PRICING_CACHE_KEY, JSON.stringify(overrides));
  } catch {
    // Storage disabled (private mode): the fetch still keeps this session correct.
  }
}

export const packageById = (id: string | null): Package | null =>
  PACKAGES.find((p) => p.id === id) ?? null;

export const INCLUDED: Array<{ title: string; body: string }> = [
  {
    title: 'Units and floors',
    body: 'Clients switch between units and floors, priced in ₹, with the same names and numbers you set.',
  },
  {
    title: 'Link and password',
    body: 'One private link per project. No login, no app to install, and you can change the password or turn the link off at any time.',
  },
  {
    title: 'Any screen',
    body: 'The same scene, framed for the phone a client is actually holding as well as the tablet in a meeting room.',
  },
  {
    title: 'Measure and walk through',
    body: 'Check a dimension, set the opening view and move through the building room by room.',
  },
  {
    title: 'Your settings, kept',
    body: 'The units, floor names and opening view you approve are exactly what the client sees.',
  },
  {
    title: 'Invoice and GST',
    body: 'A proper GST invoice on receipt of the advance, with the balance due before handover.',
  },
];

export const STEPS: Array<{ title: string; body: string }> = [
  {
    title: 'Send the model',
    body: 'A .glb or .gltf export from SketchUp, Revit, Rhino or 3ds Max, along with drawings and finish references.',
  },
  {
    title: 'We set the scene',
    body: 'Units, floor names, lighting and the opening view are set up, and you approve a private preview link.',
  },
  {
    title: 'You share the link',
    body: 'The client opens it with the password you set, on whatever device they have, with no account to create.',
  },
  {
    title: 'The client signs off',
    body: 'Notes come back on the same model, and the revision rounds included in your package are applied.',
  },
];

export const FAQS: Array<{ q: string; a: string }> = [
  {
    q: 'What do you need from us to start?',
    a: 'A 3D model exported as .glb or .gltf, the drawings it was built from, and any finish or material references you want the client to see. If the model is not ready we can quote for building it.',
  },
  {
    q: 'How long does a package take?',
    a: 'Walkthrough is typically five to seven working days from receiving a clean model, Studio seven to ten, and Signature three to four weeks depending on the interiors.',
  },
  {
    q: 'Does the client need an account or an app?',
    a: 'No. They open the link you send, enter the password, and the model loads in the browser - phone, tablet or desktop.',
  },
  {
    q: 'Can anyone find the link?',
    a: 'No. The link is not listed or indexed anywhere, and it stays locked until the password is entered. You can change the password or switch sharing off from your dashboard at any time.',
  },
  {
    q: 'What happens after the hosting period?',
    a: 'The project stays in your dashboard. Extending hosting is billed at ₹2,500 per project per year, and your files and renders are yours to keep either way.',
  },
  {
    q: 'How do we pay?',
    a: 'Pay online through the payment link on this page, or ask for a bank transfer or UPI details with the GST invoice. Half the package fee starts the work; the balance is due before handover.',
  },
];
