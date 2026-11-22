import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import SadcCorridors from './SadcCorridors';
import type { BorderPost, ReferenceProvenance, TradeCorridor, WalvisVsDurban } from '../../api/forwardingApi';

const h = vi.hoisted(() => ({
  getBorderPosts: vi.fn(),
  getCorridors: vi.fn(),
  walvisVsDurban: vi.fn(),
}));

vi.mock('../../api/forwardingApi', () => ({
  getBorderPosts: h.getBorderPosts,
  getCorridors: h.getCorridors,
  walvisVsDurban: h.walvisVsDurban,
}));

const PROVENANCE: ReferenceProvenance = {
  source: 'STATIC_REFERENCE',
  observed: false,
  measuredByFlowOps: false,
  compiledAsOf: null,
  basis:
    'Hand-compiled reference figures for Southern African border posts and trade corridors. ' +
    'Not measured by FlowOps, not supplied by a border authority, and not a live feed.',
};

const post = (over: Partial<BorderPost> = {}): BorderPost =>
  ({
    code: 'BEIT_BRIDGE',
    name: 'Beit Bridge',
    countries: ['ZA', 'ZW'],
    lat: -22.2167,
    lng: 30.0,
    avgWaitHours: 12,
    peakWaitHours: 48,
    operatingHours: '24/7',
    is24Hour: true,
    requiredDocs: ['passport', 'customs-declaration'],
    congestionLevel: 'CRITICAL',
    notes: 'Busiest SA border.',
    provenance: PROVENANCE,
    ...over,
  }) as BorderPost;

const corridor = (over: Partial<TradeCorridor> = {}): TradeCorridor =>
  ({
    code: 'NORTH_SOUTH',
    name: 'North-South Corridor',
    origin: 'Durban (ZA)',
    destination: 'Lusaka (ZM)',
    distanceKm: 2800,
    avgTransitDays: 5,
    borderPosts: ['BEIT_BRIDGE', 'CHIRUNDU'],
    countries: ['ZA', 'ZW', 'ZM'],
    fuelCostEstimate: 1700,
    tollCostEstimate: 200,
    riskLevel: 'HIGH',
    keyRisks: ['Beit Bridge (12h+ wait)'],
    alternativePort: 'Walvis Bay via Trans-Caprivi',
    provenance: PROVENANCE,
    ...over,
  }) as TradeCorridor;

const renderPage = () =>
  render(
    <MemoryRouter>
      <SadcCorridors />
    </MemoryRouter>,
  );

/**
 * The figures on this page are hand-compiled constants on the server. The page
 * used to say so in a sentence a developer wrote; it now prints the basis the
 * API sends, so the label cannot drift from the data, and every post carries a
 * REFERENCE marker next to its congestion band.
 */
const PORT_WAIT_PROVENANCE = {
  source: 'STATIC_REFERENCE' as const,
  observed: false as const,
  liveReading: null,
  basis:
    'Port wait is a fixed reference constant per port (Walvis Bay 1.5d, Durban 3d), ' +
    'not a measurement of berth or anchorage waiting time.',
};

const comparison = (over: Partial<WalvisVsDurban> = {}): WalvisVsDurban => ({
  walvisBay: { transitDays: 4, portWait: 1.5, borderWait: 2, totalDays: 4.1, cost: 1500, risk: 'MEDIUM' },
  durban: { transitDays: 5, portWait: 3, borderWait: 18, totalDays: 5.9, cost: 1700, risk: 'HIGH' },
  recommendation: 'Walvis Bay saves 1.8 days — RECOMMENDED for Lusaka',
  savingsDays: 1.8,
  savingsCost: 200,
  provenance: PROVENANCE,
  portWaitProvenance: PORT_WAIT_PROVENANCE,
  ...over,
});

describe('SadcCorridors labels reference data as reference data', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getCorridors.mockResolvedValue([corridor()]);
    h.walvisVsDurban.mockResolvedValue(null);
  });

  it('prints the basis the API sent instead of a hardcoded claim', async () => {
    h.getBorderPosts.mockResolvedValue([post()]);
    renderPage();

    const note = await screen.findByTestId('provenance-note');
    await waitFor(() => expect(note.textContent).toContain('Hand-compiled reference figures'));
    expect(note.textContent).toContain('not a live feed');
    expect(screen.getByText(/SADC Corridor Reference/i)).toBeTruthy();
    expect(screen.queryByText(/SADC Corridor Intelligence/i)).toBeNull();
  });

  it('falls back to the pre-provenance wording when the API sends no basis', async () => {
    const { provenance: _ignored, ...legacy } = post();
    h.getBorderPosts.mockResolvedValue([legacy as BorderPost]);
    renderPage();

    const note = await screen.findByTestId('provenance-note');
    await waitFor(() => expect(note.textContent).toContain('Unverified static reference figures'));
    expect(note.textContent).toContain('Not live gate readings');
  });

  it('marks each border post congestion band as REFERENCE, longest wait first', async () => {
    h.getBorderPosts.mockResolvedValue([
      post({ code: 'NGOMA', name: 'Ngoma Bridge', avgWaitHours: 1, congestionLevel: 'LOW' }),
      post(),
    ]);
    renderPage();

    fireEvent.click(await screen.findByText('Border posts'));

    await waitFor(() => expect(screen.getAllByText('REFERENCE').length).toBe(2));
    // Beit Bridge (12h reference wait) is listed before Ngoma (1h).
    const names = screen.getAllByText(/Beit Bridge|Ngoma Bridge/).map((n) => n.textContent);
    expect(names[0]).toContain('Beit Bridge');
    expect(names[1]).toContain('Ngoma Bridge');
    expect(screen.getByText('CRITICAL')).toBeTruthy();
  });
});

describe('SadcCorridors — the port-wait figure is labelled at the number', () => {
  /**
   * THE DEFECT THIS PINS
   * --------------------
   * The comparison tile rendered "Port wait: 3d" in the same layout as the cost
   * and transit figures, both of which look like outputs. The page header does
   * say the data is unverified, but a header is not a label on a figure: the
   * reader's eye is on the number, and port wait there is a hard-coded constant
   * per port (Walvis Bay 1.5d, Durban 3d) that nothing observes.
   *
   * This is the same failure the port-intel module was written to remove, sitting
   * next door in the forwarding surface — a reference number rendered where a
   * measurement belongs. Now the figure itself says "(ref)" and carries the
   * basis, and the savings sentence says what the reference table shows rather
   * than what the shipment will save.
   */
  beforeEach(() => {
    vi.clearAllMocks();
    h.getCorridors.mockResolvedValue([corridor()]);
    h.getBorderPosts.mockResolvedValue([post()]);
    h.walvisVsDurban.mockResolvedValue(comparison());
  });

  const runComparison = async () => {
    renderPage();
    // The comparison lives behind its own tab; the default tab is Corridors.
    fireEvent.click(await screen.findByText('Walvis vs Durban'));
    fireEvent.change(await screen.findByPlaceholderText(/Lusaka, Gaborone/i), {
      target: { value: 'Lusaka' },
    });
    fireEvent.click(screen.getByText('Compare'));
    // The recommendation, the savings line and the basis all live in one block;
    // wait for a figure that only appears once `cmp` is populated.
    await waitFor(() => expect(screen.getAllByText(/Port wait \(ref\)/i)).toHaveLength(2));
  };

  it('marks the port-wait figure as a reference, not an observation', async () => {
    await runComparison();

    // Both tiles (Walvis Bay and Durban) must be labelled.
    const labels = screen.getAllByText(/Port wait \(ref\)/i);
    expect(labels).toHaveLength(2);
    expect(screen.queryByText(/^Port wait:/i)).toBeNull();
  });

  it('prints the port-wait basis the API sent, next to the numbers', async () => {
    await runComparison();
    expect(
      screen.getAllByText(/not a measurement of berth or anchorage waiting time/i).length,
    ).toBeGreaterThan(0);
  });

  it('explains the figure on the label itself, not only in the block below', async () => {
    // The block below is easy to scroll past; the hover text is what a reader
    // gets when their pointer is ON the number they are questioning. Both exist
    // because they serve different moments — this asserts the second one, which
    // no other test covered (deleting it left the suite green).
    await runComparison();
    const cells = screen.getAllByTitle(/fixed reference constant/i);
    expect(cells).toHaveLength(2);
  });

  it('does not claim the shipment SAVES days against an unmeasured baseline', async () => {
    await runComparison();
    // "reference shows" describes the table; "saves" asserts an outcome.
    expect(screen.getByText(/reference shows ~1\.8 days/i)).toBeTruthy();
    expect(screen.queryByText(/saves ~1\.8 days/i)).toBeNull();
  });

  it('survives an older API that sends no port-wait provenance', async () => {
    // The fallback must still label the figure — an absent block is not licence
    // to render an unlabelled number.
    const { portWaitProvenance: _omit, ...legacy } = comparison();
    h.walvisVsDurban.mockResolvedValue(legacy as WalvisVsDurban);
    await runComparison();

    expect(screen.getAllByText(/Port wait \(ref\)/i)).toHaveLength(2);
  });
});
