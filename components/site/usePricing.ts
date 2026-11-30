import { useEffect, useState } from 'react';
import { projectId } from '../../supabase/client';
import {
  PACKAGES,
  applyPricingOverrides,
  readCachedPricing,
  writeCachedPricing,
  type Package,
  type PackageOverrides,
} from './pricing';

/**
 * Prices and payment links for the public site.
 *
 * Shipped defaults come from pricing.ts; the admin can change them in Settings ->
 * Packages, which saves them with the admin settings and exposes them through
 * GET /public/pricing. One shared fetch (not one per component) so the pricing page, the
 * contact prefill and the navbar all show the same numbers.
 */

const functionsBaseUrl = `https://${projectId}.supabase.co/functions/v1/make-server-cf230d31`;

let cachedPackages: Package[] | null = null;
let inflight: Promise<Package[]> | null = null;

async function fetchPricing(): Promise<Package[]> {
  const response = await fetch(`${functionsBaseUrl}/public/pricing`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const json = await response.json();
  const overrides: PackageOverrides | null =
    json?.packages && typeof json.packages === 'object' ? (json.packages as PackageOverrides) : null;
  writeCachedPricing(overrides);
  return applyPricingOverrides(PACKAGES, overrides);
}

function initialPackages(): Package[] {
  if (cachedPackages) return cachedPackages;
  cachedPackages = applyPricingOverrides(PACKAGES, readCachedPricing());
  return cachedPackages;
}

export function usePackages(): Package[] {
  const [packages, setPackages] = useState<Package[]>(initialPackages);

  useEffect(() => {
    let alive = true;
    if (!inflight) {
      inflight = fetchPricing()
        .then((next) => {
          cachedPackages = next;
          return next;
        })
        .finally(() => {
          inflight = null;
        });
    }
    inflight
      .then((next) => {
        if (alive) setPackages(next);
      })
      .catch(() => {
        // Backend not reachable yet (or the pricing endpoint is not deployed): the
        // defaults/cached copy already on screen are what the studio would charge.
      });
    return () => {
      alive = false;
    };
  }, []);

  return packages;
}

export function packageById(packages: Package[], id: string | null): Package | null {
  if (!id) return null;
  return packages.find((p) => p.id === id) ?? null;
}
