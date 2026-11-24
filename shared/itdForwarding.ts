/**
 * ── ITD's forwarding leg ────────────────────────────────────────────────────
 *
 * A postal-service docket (`items.dispatch_type === "Postal"`: BMS DDP LITE,
 * BMS PRINTED MATERIAL, BOMBINO GOFO) is two bookings inside ITD: the AWB, and
 * a last-mile booking with the US carrier (UniUni, GOFO, USPS…). The second
 * gives the forwarding number (`data.forwording_no`, ITD's spelling) and the
 * forwarding label (the extra PDF, `<ts>_<seq>_<forwarding no>_label.pdf`).
 *
 * When the carrier refuses that second booking ITD still answers
 * `success: true` with the AWB and puts the refusal in `errors`
 * ("Cannot create order: postal code not in service: 08502"). Nothing else
 * says so: BOM-100332, 100333, 100339, 100340 and 100352 all went out with no
 * forwarding number or label, and nobody was told. There is no ITD endpoint to
 * redo the forwarding booking; ITD fixes it on their portal (change vendor).
 */

export type DocketForwarding = {
  /** The US carrier's tracking number, when ITD booked the forwarding leg. */
  number: string | null;
  /** A postal-service AWB that came back without one (and so without its label). */
  missing: boolean;
  /** What ITD reported alongside an AWB it still issued. Empty when nothing. */
  warnings: string[];
};

const NONE: DocketForwarding = { number: null, missing: false, warnings: [] };

export function isPostalDispatch(items: unknown): boolean {
  const type = items && typeof items === "object" ? (items as Record<string, unknown>).dispatch_type : null;
  return typeof type === "string" && type.trim().toLowerCase() === "postal";
}

/**
 * Read the forwarding leg off a stored create_docket answer
 * (`orders.itd_docket_response`). Test dockets and AWBs saved by hand carry
 * no ITD answer and report nothing.
 */
export function docketForwarding(response: unknown, items: unknown): DocketForwarding {
  if (!response || typeof response !== "object") return NONE;
  const r = response as { test?: unknown; errors?: unknown; data?: unknown };
  if (r.test === true) return NONE;

  const data = r.data && typeof r.data === "object" ? (r.data as Record<string, unknown>) : null;
  if (!data?.awb_no) return NONE;
  const raw = data.forwording_no ?? data.forwarding_no;
  const number = typeof raw === "string" && raw.trim() ? raw.trim() : null;

  const warnings = Array.isArray(r.errors)
    ? r.errors.filter((e): e is string => typeof e === "string" && e.trim() !== "").map((e) => e.trim())
    : [];

  return { number, missing: !number && isPostalDispatch(items), warnings };
}
