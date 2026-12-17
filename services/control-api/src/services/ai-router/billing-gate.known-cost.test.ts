import { describe, it, expect, vi, beforeEach } from 'vitest';

const grantLease = vi.fn();
vi.mock('../lease-service.js', () => ({
  grantLease: (...args: unknown[]) => grantLease(...args),
  settleLease: vi.fn(),
}));

const { acquireNominal, InsufficientCreditsError, MIN_LEASE_USD } = await import('./billing-gate.js');

const pool = {} as never;

describe('acquireNominal — known-cost admission', () => {
  beforeEach(() => {
    grantLease.mockReset();
  });

  it('passes the known cost to grantLease as admission headroom, holding only the nominal amount', async () => {
    grantLease.mockResolvedValue({
      leaseId: 'l1', amountGranted: MIN_LEASE_USD, expiresAt: new Date(), balanceUsd: 5, floorUsd: 0,
    });
    await acquireNominal(pool, 'u', 'o', 'us-east-1', 60, 1.24);
    expect(grantLease).toHaveBeenCalledWith(pool, expect.objectContaining({
      amountUsd: MIN_LEASE_USD,
      allowFloor: true,
      admitHeadroomUsd: 1.24,
    }));
  });

  it('defaults the known cost to 0 (bare floor admission)', async () => {
    grantLease.mockResolvedValue({
      leaseId: 'l1', amountGranted: MIN_LEASE_USD, expiresAt: new Date(), balanceUsd: 5, floorUsd: 0,
    });
    await acquireNominal(pool, 'u', 'o', 'us-east-1', 60);
    expect(grantLease).toHaveBeenCalledWith(pool, expect.objectContaining({ admitHeadroomUsd: 0 }));
  });

  it('throws InsufficientCreditsError when grantLease refuses on headroom', async () => {
    grantLease.mockResolvedValue({
      leaseId: null, amountGranted: 0, expiresAt: new Date(), balanceUsd: 0.3, floorUsd: 0,
    });
    await expect(acquireNominal(pool, 'u', 'o', 'us-east-1', 60, 1.24))
      .rejects.toBeInstanceOf(InsufficientCreditsError);
  });
});
