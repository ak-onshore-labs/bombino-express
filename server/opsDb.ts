/**
 * Phase 3A — Ops order reads (board + detail).
 *
 * Separate from ordersDb / agentDb so Aditya's modules stay untouched.
 * No ownership filter: admin/super_admin see every order.
 */

import { supabase } from "./supabaseClient.js";
import { explainDocketError, type DocketFailure } from "../shared/docketError.js";
import { dbClient, logDbError, type DbError } from "./db/client.js";
import {
  cancellationState,
  openAgentCancellation,
  readAgentCancellation,
  readCancellationRequest,
  type Order,
  type OrderStatus,
} from "../shared/orderContract.js";
import {
  applyOpsBoardQuery,
  filterConfigForSection,
  type OpsBoardFilters,
  type OpsBoardSection,
  type OpsBoardSort,
} from "../shared/opsBoardQuery.js";
import { nowInIst, startOfIstDayIso } from "../shared/istTime.js";
import { isTestAwb, isTestOrderMetadata } from "../shared/testOrders.js";
import { pointsUsedOf } from "../shared/rewards.js";
import { docketForwarding, type DocketForwarding } from "../shared/itdForwarding.js";
import { getUserContactsByIds, toOrder, type OrderRow } from "./ordersDb.js";
import { reconcilePaymentStatus } from "./paymentsDb.js";

/** PostgREST default max-rows is ~1000; page past that so export never truncates. */
const EXPORT_PAGE_SIZE = 1000;

// origin_address: where the parcel is in India — the branch's view of an
// order. The US receiver means nothing to the person running pickups.
const BOARD_COLUMNS =
  "id, order_no, user_id, guest_ref, guest_name, guest_email, guest_phone, status, created_at, pickup_request, pickup_date, payment_method, payment_status, is_cod, quoted_amount, final_amount, consignee, agent_id, awb_no, metadata, origin_address:addresses(address_line_2, city, pincode), dispatch_type:items->>dispatch_type, itd_test:itd_docket_response->test, itd_awb:itd_docket_response->data->>awb_no, itd_forwarding_no:itd_docket_response->data->>forwording_no, itd_errors:itd_docket_response->errors";

const DETAIL_COLUMNS =
  "id, order_no, user_id, guest_ref, guest_name, guest_email, guest_phone, status, pickup_request, pickup_date, origin_address_id, consignee, items, booked_weight, quoted_amount, packaging_required, payment_method, payment_status, is_cod, agent_id, actual_weight, final_amount, awb_no, itd_docket_response, metadata, created_at, updated_at";

// The order page also shows where the parcel is collected from.
const DETAIL_COLUMNS_WITH_ORIGIN =
  "id, order_no, user_id, guest_ref, guest_name, guest_email, guest_phone, status, pickup_request, pickup_date, origin_address_id, consignee, items, booked_weight, quoted_amount, packaging_required, payment_method, payment_status, is_cod, agent_id, actual_weight, final_amount, awb_no, itd_docket_response, metadata, created_at, updated_at, origin_address:addresses(address_line_1, address_line_2, city, pincode)";

const logSupabaseError = (operation: string, error: DbError): void =>
  logDbError("opsDb", operation, error);

const getSupabaseClient = () => dbClient("opsDb");

function consigneeField(
  consignee: unknown,
  keys: string[]
): string | null {
  if (!consignee || typeof consignee !== "object" || Array.isArray(consignee)) {
    return null;
  }
  const c = consignee as Record<string, unknown>;
  for (const key of keys) {
    const v = c[key];
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return null;
}

export type OpsBoardOrder = {
  id: string;
  order_no: string;
  user_id: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  guest_ref: string | null;
  guest_name: string | null;
  guest_email: string | null;
  guest_phone: string | null;
  status: string;
  created_at: string;
  pickup_request: number;
  pickup_date: string | null;
  payment_method: string;
  payment_status: string;
  is_cod: boolean;
  quoted_amount: number | null;
  final_amount: number | null;
  consignee_name: string | null;
  consignee_city: string | null;
  /** Pickup locality (address line 2, else city), from the origin address. */
  pickup_area: string | null;
  pickup_pincode: string | null;
  agent_id: string | null;
  agent_name: string | null;
  awb_no: string | null;
  /**
   * Why this order has no AWB despite having been expected to get one at
   * booking. Null on every ordinary order — including every guest and
   * local-account order, which are never docketed at booking in the first
   * place and are simply waiting for ops.
   */
  docket_error: string | null;
  /** What usually causes that refusal and what to do (shared/docketError.ts). */
  docket_error_hint: string | null;
  /** What the pre-check found missing, for ops to fix. */
  docket_error_problems: string[];
  /** Who acts next on a failed docket: "auto", "ops" or "check_itd". */
  docket_retry: string | null;
  /** ITD's forwarding (US carrier) number, when the AWB came with one. */
  forwarding_no: string | null;
  /** A postal-service AWB without a forwarding number or label (shared/itdForwarding.ts). */
  forwarding_missing: boolean;
  /** What ITD reported alongside an AWB it still issued. */
  forwarding_warnings: string[];
  /** An agent cancelled this pickup and the branch has yet to act on it. */
  agent_cancellation: OpsAgentCancellation | null;
  /** Booked on a test number (shared/testOrders.ts). */
  is_test: boolean;
  /** Reward points still applied to this order (`metadata.reward_points_used`). */
  points_used: number;
};

export type OpsOrderDetail = {
  id: string;
  order_no: string;
  /** Booked on a test number (shared/testOrders.ts). */
  is_test: boolean;
  user_id: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  guest_ref: string | null;
  guest_name: string | null;
  guest_email: string | null;
  guest_phone: string | null;
  status: string;
  pickup_request: number;
  pickup_date: string | null;
  origin_address_id: string | null;
  /** Full pickup address on one line, when the order page asked for it. */
  pickup_address: string | null;
  pickup_area: string | null;
  pickup_pincode: string | null;
  consignee: unknown;
  items: unknown;
  booked_weight: number | null;
  quoted_amount: number | null;
  packaging_required: boolean;
  payment_method: string;
  payment_status: string;
  is_cod: boolean;
  agent_id: string | null;
  agent_name: string | null;
  /** The assigned agent's number, for the branch to call. Order page only. */
  agent_phone: string | null;
  actual_weight: number | null;
  final_amount: number | null;
  awb_no: string | null;
  itd_docket_response: unknown;
  metadata: unknown;
  docket_error: string | null;
  /** What usually causes that refusal and what to do (shared/docketError.ts). */
  docket_error_hint: string | null;
  /** What the pre-check found missing, for ops to fix. */
  docket_error_problems: string[];
  /** Who acts next on a failed docket: "auto", "ops" or "check_itd". */
  docket_retry: string | null;
  /** ITD's forwarding (US carrier) number, when the AWB came with one. */
  forwarding_no: string | null;
  /** A postal-service AWB without a forwarding number or label (shared/itdForwarding.ts). */
  forwarding_missing: boolean;
  /** What ITD reported alongside an AWB it still issued. */
  forwarding_warnings: string[];
  /** An agent's cancellation, open or already dealt with. */
  agent_cancellation: OpsAgentCancellation | null;
  created_at: string;
  updated_at: string;
};

/**
 * An agent's cancellation, for the console (shared/orderContract.ts
 * `readAgentCancellation`). `open` while the pickup still needs a new agent.
 */
export type OpsAgentCancellation = {
  at: string;
  /** The order's status when the agent cancelled. */
  from_status: OrderStatus;
  open: boolean;
  agent_id: string;
  agent_name: string | null;
  agent_phone: string | null;
};

function agentCancellationFor(
  row: Record<string, unknown>,
  onlyOpen: boolean
): OpsAgentCancellation | null {
  const order = {
    metadata: (row.metadata as Record<string, unknown> | null) ?? null,
    status: String(row.status) as OrderStatus,
    agent_id: (row.agent_id as string | null) ?? null,
  };
  const c = readAgentCancellation(order);
  if (!c) return null;
  const open = openAgentCancellation(order) !== null;
  if (onlyOpen && !open) return null;
  return { ...c, open, agent_name: null, agent_phone: null };
}

export type OpsOrderEvent = {
  id: string;
  status: string;
  note: string | null;
  actor_user_id: string | null;
  metadata: unknown;
  created_at: string;
};

/**
 * The message left by a docket that was attempted at booking and refused.
 *
 * Derived here rather than handing the client `metadata` wholesale: the blob
 * also carries the cancellation request and the guest's signed contract, none
 * of which the board has any business seeing. See `recordBookingDocketError`
 * in server/ordersDb.ts for who writes it.
 */
function docketFailure(metadata: unknown): DocketFailure | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const err = (metadata as Record<string, unknown>).docket_error;
  if (!err || typeof err !== "object" || Array.isArray(err)) return null;
  const { message, stage, retry } = err as Record<string, unknown>;
  if (typeof message !== "string" || message.trim() === "") return null;
  return explainDocketError(
    message,
    typeof stage === "string" ? stage : null,
    typeof retry === "string" ? retry : null
  );
}

/** What the pre-check found missing (server/docketFiling.ts), for ops to fix. */
function docketErrorProblems(metadata: unknown): string[] {
  const err = (metadata as Record<string, unknown> | null)?.docket_error as { problems?: unknown } | undefined;
  return Array.isArray(err?.problems) ? err.problems.filter((p): p is string => typeof p === "string") : [];
}

/** Who acts next: "auto" (the retry sweep), "ops", or "check_itd". Null when nothing failed. */
function docketErrorRetry(metadata: unknown): string | null {
  const err = (metadata as Record<string, unknown> | null)?.docket_error as { retry?: unknown } | undefined;
  if (!err) return null;
  return typeof err.retry === "string" ? err.retry : "ops";
}

/** ITD's own reason, without the HTTP wrapping it was stored in. */
function docketErrorMessage(metadata: unknown): string | null {
  return docketFailure(metadata)?.reason ?? null;
}

function docketErrorHint(metadata: unknown): string | null {
  return docketFailure(metadata)?.opsHint ?? null;
}

function toNum(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseNullableString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed !== "" ? trimmed : null;
}

/**
 * The board reads only the forwarding bits of the stored ITD answer, not the
 * whole thing (it carries the label PDFs), so the answer is rebuilt from them.
 */
function boardForwarding(row: Record<string, unknown>): DocketForwarding {
  if (!row.itd_awb) return docketForwarding(null, null);
  return docketForwarding(
    {
      test: row.itd_test,
      errors: row.itd_errors,
      data: { awb_no: row.itd_awb, forwording_no: row.itd_forwarding_no },
    },
    { dispatch_type: row.dispatch_type }
  );
}

function forwardingFields(f: DocketForwarding): {
  forwarding_no: string | null;
  forwarding_missing: boolean;
  forwarding_warnings: string[];
} {
  return { forwarding_no: f.number, forwarding_missing: f.missing, forwarding_warnings: f.warnings };
}

function mapBoardRow(row: Record<string, unknown>): OpsBoardOrder {
  return {
    id: String(row.id),
    order_no: String(row.order_no),
    user_id: parseNullableString(row.user_id),
    customer_name: null,
    customer_phone: null,
    guest_ref: parseNullableString(row.guest_ref),
    guest_name: parseNullableString(row.guest_name),
    guest_email: parseNullableString(row.guest_email),
    guest_phone: parseNullableString(row.guest_phone),
    status: String(row.status),
    created_at: String(row.created_at),
    pickup_request: row.pickup_request === 2 ? 2 : 1,
    pickup_date: (row.pickup_date as string | null) ?? null,
    payment_method: String(row.payment_method),
    payment_status: String(row.payment_status),
    is_cod: Boolean(row.is_cod),
    quoted_amount: toNum(row.quoted_amount),
    final_amount: toNum(row.final_amount),
    consignee_name: consigneeField(row.consignee, ["name", "full_name"]),
    consignee_city: consigneeField(row.consignee, ["city", "consignee_city"]),
    pickup_area: originField(row.origin_address, "address_line_2") ?? originField(row.origin_address, "city"),
    pickup_pincode: originField(row.origin_address, "pincode"),
    agent_id: (row.agent_id as string | null) ?? null,
    agent_name: null,
    awb_no: (row.awb_no as string | null) ?? null,
    docket_error: docketErrorMessage(row.metadata),
    docket_error_hint: docketErrorHint(row.metadata),
    docket_error_problems: docketErrorProblems(row.metadata),
    docket_retry: docketErrorRetry(row.metadata),
    ...forwardingFields(boardForwarding(row)),
    agent_cancellation: agentCancellationFor(row, true),
    is_test: isTestOrderMetadata(row.metadata),
    points_used: pointsUsedOf(row.metadata),
  };
}

/** One trimmed string off the embedded origin address (object, or one-row array). */
function originField(address: unknown, key: string): string | null {
  const row = Array.isArray(address) ? address[0] : address;
  if (!row || typeof row !== "object") return null;
  return parseNullableString((row as Record<string, unknown>)[key]);
}

function mapDetailRow(row: Record<string, unknown>): OpsOrderDetail {
  return {
    id: String(row.id),
    order_no: String(row.order_no),
    is_test: isTestOrderMetadata(row.metadata),
    user_id: parseNullableString(row.user_id),
    customer_name: null,
    customer_phone: null,
    guest_ref: parseNullableString(row.guest_ref),
    guest_name: parseNullableString(row.guest_name),
    guest_email: parseNullableString(row.guest_email),
    guest_phone: parseNullableString(row.guest_phone),
    status: String(row.status),
    pickup_request: row.pickup_request === 2 ? 2 : 1,
    pickup_date: (row.pickup_date as string | null) ?? null,
    origin_address_id: (row.origin_address_id as string | null) ?? null,
    pickup_address:
      ["address_line_1", "address_line_2", "city", "pincode"]
        .map((key) => originField(row.origin_address, key))
        .filter(Boolean)
        .join(", ") || null,
    pickup_area: originField(row.origin_address, "address_line_2") ?? originField(row.origin_address, "city"),
    pickup_pincode: originField(row.origin_address, "pincode"),
    consignee: row.consignee ?? null,
    items: row.items ?? null,
    booked_weight: toNum(row.booked_weight),
    quoted_amount: toNum(row.quoted_amount),
    packaging_required: row.packaging_required === true,
    payment_method: String(row.payment_method),
    payment_status: String(row.payment_status),
    is_cod: Boolean(row.is_cod),
    agent_id: (row.agent_id as string | null) ?? null,
    agent_name: null,
    agent_phone: null,
    actual_weight: toNum(row.actual_weight),
    final_amount: toNum(row.final_amount),
    awb_no: (row.awb_no as string | null) ?? null,
    itd_docket_response: row.itd_docket_response ?? null,
    metadata: row.metadata ?? null,
    docket_error: docketErrorMessage(row.metadata),
    docket_error_hint: docketErrorHint(row.metadata),
    docket_error_problems: docketErrorProblems(row.metadata),
    docket_retry: docketErrorRetry(row.metadata),
    ...forwardingFields(docketForwarding(row.itd_docket_response, row.items)),
    agent_cancellation: agentCancellationFor(row, false),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

/** Batch-resolve agent_id → full_name. Missing contacts stay null. */
async function withAgentNames<T extends { agent_id: string | null; agent_name: string | null }>(
  orders: T[]
): Promise<T[]> {
  const ids = orders
    .map((order) => order.agent_id)
    .filter((id): id is string => Boolean(id));
  if (ids.length === 0) return orders;

  const contacts = await getUserContactsByIds(ids);
  return orders.map((order) => {
    if (!order.agent_id) return order;
    const name = contacts.get(order.agent_id)?.full_name?.trim();
    return { ...order, agent_name: name ? name : null };
  });
}

/** Batch-resolve user_id → account-holder full_name and phone. Missing contacts stay null. */
async function withCustomerNames<
  T extends {
    user_id: string | null;
    customer_name: string | null;
    customer_phone: string | null;
  },
>(orders: T[]): Promise<T[]> {
  const ids = orders
    .map((order) => order.user_id)
    .filter((id): id is string => Boolean(id));
  if (ids.length === 0) return orders;

  const contacts = await getUserContactsByIds(ids);
  return orders.map((order) => {
    if (!order.user_id) return order;
    const contact = contacts.get(order.user_id);
    const name = contact?.full_name?.trim();
    const phone = contact?.phone?.trim();
    return {
      ...order,
      customer_name: name ? name : null,
      customer_phone: phone ? phone : null,
    };
  });
}

async function withBoardNames(orders: OpsBoardOrder[]): Promise<OpsBoardOrder[]> {
  const withAgents = await withAgentNames(orders);
  return withCustomerNames(withAgents);
}

/** Newest-first board list. Hard cap 200. Optional exact status filter. */
export async function listAllOrdersForOps(opts: {
  status?: string;
  limit?: number;
}): Promise<OpsBoardOrder[] | null> {
  const client = getSupabaseClient();
  if (!client) return null;

  const limit = opts.limit ?? 200;
  let query = client
    .from("orders")
    .select(BOARD_COLUMNS)
    .order("created_at", { ascending: false })
    .limit(limit);

  if (opts.status) {
    query = query.eq("status", opts.status);
  }

  const { data, error } = await query;
  if (error) {
    logSupabaseError("listAllOrdersForOps", error);
    return null;
  }

  return withBoardNames((data ?? []).map((row) => mapBoardRow(row as Record<string, unknown>)));
}

/**
 * Mark an order test or real by hand (PUT /api/ops/orders/:id/test).
 *
 * Marking it real takes off a test AWB, so the order can be filed with ITD
 * like any other. A real ITD AWB stays either way: that shipment exists in
 * ITD whatever the order is marked here.
 *
 * Read-then-write: `metadata` is one jsonb value, so its other keys are
 * carried across by hand.
 */
export async function setOrderTestMark(
  id: string,
  test: boolean
): Promise<{ changed: boolean; removedAwb: string | null } | null> {
  const client = getSupabaseClient();
  if (!client) return null;

  const { data, error } = await client.from("orders").select("metadata, awb_no").eq("id", id).maybeSingle();
  if (error) {
    logSupabaseError("setOrderTestMark.read", error);
    return null;
  }
  if (!data) return null;

  const metadata =
    data.metadata && typeof data.metadata === "object" ? (data.metadata as Record<string, unknown>) : {};
  if (isTestOrderMetadata(metadata) === test) return { changed: false, removedAwb: null };

  const awb = typeof data.awb_no === "string" ? data.awb_no : null;
  const removedAwb = !test && isTestAwb(awb) ? awb : null;
  const { test: _old, ...rest } = metadata;
  const update: Record<string, unknown> = {
    metadata: test ? { ...rest, test: true } : rest,
    updated_at: new Date().toISOString(),
  };
  if (removedAwb) {
    update.awb_no = null;
    update.itd_docket_response = null;
  }

  const { error: writeError } = await client.from("orders").update(update).eq("id", id);
  if (writeError) {
    logSupabaseError("setOrderTestMark.write", writeError);
    return null;
  }
  return { changed: true, removedAwb };
}

/** Full order by id — no user_id filter. */
export async function getOrderByIdForOps(id: string): Promise<OpsOrderDetail | null> {
  const client = getSupabaseClient();
  if (!client) return null;

  const { data, error } = await client
    .from("orders")
    .select(DETAIL_COLUMNS_WITH_ORIGIN)
    .eq("id", id)
    .maybeSingle();

  if (error) {
    logSupabaseError("getOrderByIdForOps", error);
    return null;
  }
  if (!data) return null;

  const [detail] = await withCustomerNames(
    await withAgentNames([mapDetailRow(data as Record<string, unknown>)])
  );
  if (!detail) return null;
  // The agent on the job and, if one handed it back, who: both by name and
  // number, because the branch rings them. One lookup for both.
  const cancelledBy = detail.agent_cancellation?.agent_id ?? null;
  const ids = [detail.agent_id, cancelledBy].filter((id): id is string => Boolean(id));
  if (ids.length > 0) {
    const contacts = await getUserContactsByIds(ids);
    if (detail.agent_id) {
      detail.agent_phone = contacts.get(detail.agent_id)?.phone ?? null;
    }
    if (detail.agent_cancellation && cancelledBy) {
      detail.agent_cancellation.agent_name = contacts.get(cancelledBy)?.full_name ?? null;
      detail.agent_cancellation.agent_phone = contacts.get(cancelledBy)?.phone ?? null;
    }
  }
  return detail;
}

/** Registered customer's orders — never matches null user_id (guests). */
export async function listOpsOrdersByCustomer(
  userId: string
): Promise<OpsBoardOrder[] | null> {
  const client = getSupabaseClient();
  if (!client) return null;

  const { data, error } = await client
    .from("orders")
    .select(BOARD_COLUMNS)
    .eq("user_id", userId)
    .order("created_at", { ascending: false });

  if (error) {
    logSupabaseError("listOpsOrdersByCustomer", error);
    return null;
  }

  return withBoardNames((data ?? []).map((row) => mapBoardRow(row as Record<string, unknown>)));
}

/** Unclaimed guest orders — guest_ref match and user_id still null. */
export async function listOpsOrdersByGuestRef(
  guestRef: string
): Promise<OpsBoardOrder[] | null> {
  const client = getSupabaseClient();
  if (!client) return null;

  const { data, error } = await client
    .from("orders")
    .select(BOARD_COLUMNS)
    .eq("guest_ref", guestRef)
    .is("user_id", null)
    .order("created_at", { ascending: false });

  if (error) {
    logSupabaseError("listOpsOrdersByGuestRef", error);
    return null;
  }

  return withBoardNames((data ?? []).map((row) => mapBoardRow(row as Record<string, unknown>)));
}

/** Grouped order counts for a page of registered customer ids. */
export async function countOrdersForOpsCustomers(
  userIds: string[]
): Promise<Map<string, number> | null> {
  const counts = new Map<string, number>();
  if (userIds.length === 0) return counts;

  const client = getSupabaseClient();
  if (!client) return null;

  const { data, error } = await client.rpc("ops_customer_order_counts", {
    p_ids: userIds,
  });

  if (error) {
    logSupabaseError("countOrdersForOpsCustomers", error);
    return null;
  }

  const raw = Array.isArray(data) ? data : [];
  for (const row of raw) {
    const rec = row as { user_id?: unknown; order_count?: unknown };
    if (typeof rec.user_id !== "string") continue;
    const n = typeof rec.order_count === "number" ? rec.order_count : Number(rec.order_count);
    if (Number.isFinite(n)) counts.set(rec.user_id, n);
  }
  return counts;
}

/** Unclaimed order counts for a page of guest refs. Grouped in JS — no RPC. */
export async function countOrdersForOpsGuests(
  guestRefs: string[]
): Promise<Map<string, number> | null> {
  const counts = new Map<string, number>();
  if (guestRefs.length === 0) return counts;

  const client = getSupabaseClient();
  if (!client) return null;

  const { data, error } = await client
    .from("orders")
    .select("guest_ref")
    .in("guest_ref", guestRefs)
    .is("user_id", null);

  if (error) {
    logSupabaseError("countOrdersForOpsGuests", error);
    return null;
  }

  for (const row of data ?? []) {
    const ref = (row as { guest_ref?: unknown }).guest_ref;
    if (typeof ref !== "string") continue;
    counts.set(ref, (counts.get(ref) ?? 0) + 1);
  }
  return counts;
}

/**
 * Admin-directed assign. Copies claimPickup's atomic UPDATE so self-claim and
 * ops-assign share one mutex: exactly one winner under READ COMMITTED.
 *
 * Do not import claimPickup — Aditya owns agentDb.ts.
 */
export async function assignPickup(
  orderId: string,
  agentId: string
): Promise<Order | null> {
  const client = getSupabaseClient();
  if (!client) return null;

  const { data, error } = await client
    .from("orders")
    .update({
      agent_id: agentId,
      status: "agent_accepted",
      updated_at: new Date().toISOString(),
    })
    .eq("id", orderId)
    .eq("status", "pickup_requested")
    .is("agent_id", null)
    .select(DETAIL_COLUMNS)
    .maybeSingle();

  if (error) {
    logSupabaseError("assignPickup", error);
    return null;
  }
  if (!data) return null;
  return toOrder(data as unknown as OrderRow & { metadata?: unknown });
}

/** Timeline events for an order, oldest first. */
export async function listOrderEventsForOps(
  orderId: string
): Promise<OpsOrderEvent[] | null> {
  const client = getSupabaseClient();
  if (!client) return null;

  const { data, error } = await client
    .from("order_events")
    .select("id, status, note, actor_user_id, metadata, created_at")
    .eq("order_id", orderId)
    .order("created_at", { ascending: true });

  if (error) {
    logSupabaseError("listOrderEventsForOps", error);
    return null;
  }

  return (data ?? []).map((row) => ({
    id: String(row.id),
    status: String(row.status),
    note: (row.note as string | null) ?? null,
    actor_user_id: (row.actor_user_id as string | null) ?? null,
    metadata: row.metadata ?? null,
    created_at: String(row.created_at),
  }));
}

/** Origin city/pincode for reprice — optional join off origin_address_id. */
export async function getAddressCityPincode(
  addressId: string
): Promise<{ city: string | null; pincode: string | null } | null> {
  const client = getSupabaseClient();
  if (!client) return null;

  const { data, error } = await client
    .from("addresses")
    .select("city, pincode")
    .eq("id", addressId)
    .maybeSingle();

  if (error) {
    logSupabaseError("getAddressCityPincode", error);
    return null;
  }
  if (!data) return null;

  return {
    city: typeof data.city === "string" ? data.city : null,
    pincode: typeof data.pincode === "string" ? data.pincode : null,
  };
}

/**
 * Capture hub weight + final amount and advance received_at_hub → weighed.
 * Status precondition in WHERE so a concurrent move returns null (409).
 */
export async function applyWeighResult(input: {
  orderId: string;
  expectedFrom: string;
  actualWeight: number;
  finalAmount: number;
}): Promise<Order | null> {
  const client = getSupabaseClient();
  if (!client) return null;

  const { data, error } = await client
    .from("orders")
    .update({
      actual_weight: input.actualWeight,
      final_amount: input.finalAmount,
      status: "weighed",
      updated_at: new Date().toISOString(),
    })
    .eq("id", input.orderId)
    .eq("status", input.expectedFrom)
    .select(DETAIL_COLUMNS)
    .maybeSingle();

  if (error) {
    logSupabaseError("applyWeighResult", error);
    return null;
  }
  if (!data) return null;

  // The price just changed, so what we hold may no longer match what is due:
  // a prepaid parcel that came in heavier now owes the difference and must
  // not settle until it is collected; one that came in lighter is owed a
  // refund. Recompute the flag here — it used to stay `paid` either way.
  const weighed = toOrder(data as unknown as OrderRow & { metadata?: unknown });
  const reconciled = await reconcilePaymentStatus(input.orderId);
  return reconciled ? { ...weighed, payment_status: reconciled.payment_status } : weighed;
}

export type MockDocketResponse = {
  mock: true;
  docket_id: number;
  awb_no: string;
  generated_at: string;
};

/**
 * settled → dispatched with an AWB entered by ops (`record_awb`, filed in
 * ITD's portal). Double-fire guard is `awb_no IS NULL` plus status = settled.
 */
export async function applyGenerateDocket(input: {
  orderId: string;
  awbNo: string;
  docketResponse: Record<string, unknown>;
}): Promise<Order | null> {
  const client = getSupabaseClient();
  if (!client) return null;

  const { data, error } = await client
    .from("orders")
    .update({
      status: "dispatched",
      awb_no: input.awbNo,
      itd_docket_response: input.docketResponse,
      updated_at: new Date().toISOString(),
    })
    .eq("id", input.orderId)
    .eq("status", "settled")
    .is("awb_no", null)
    .select(DETAIL_COLUMNS)
    .maybeSingle();

  if (error) {
    logSupabaseError("applyGenerateDocket", error);
    return null;
  }
  if (!data) return null;

  return toOrder(data as unknown as OrderRow & { metadata?: unknown });
}

/**
 * settled → dispatched for an order that already carries an AWB.
 *
 * The mirror of `applyGenerateDocket`: same doorway, opposite precondition.
 * That one refuses anything holding an AWB; this one refuses anything without.
 * Between them every settled order has exactly one way out, and neither can be
 * used to file a second docket for a parcel ITD already has.
 *
 * `not("awb_no", "is", null)` is the whole double-fire guard, and it lives in
 * the WHERE rather than in a prior read for the reason the rest of this file
 * does it: a zero-row result is "someone else got there first", answered as a
 * 409, not a silent overwrite.
 */
export async function applyMarkDispatched(input: {
  orderId: string;
}): Promise<Order | null> {
  const client = getSupabaseClient();
  if (!client) return null;

  const { data, error } = await client
    .from("orders")
    .update({
      status: "dispatched",
      updated_at: new Date().toISOString(),
    })
    .eq("id", input.orderId)
    .eq("status", "settled")
    .not("awb_no", "is", null)
    .select(DETAIL_COLUMNS)
    .maybeSingle();

  if (error) {
    logSupabaseError("applyMarkDispatched", error);
    return null;
  }
  if (!data) return null;

  return toOrder(data as unknown as OrderRow & { metadata?: unknown });
}

export type OpsPaymentRange = "today" | "7d";

export type OpsPaymentRow = {
  id: string;
  txn_id: string | null;
  order_id: string;
  order_no: string | null;
  amount: number;
  currency: string;
  method: string;
  collection_mode: "cash" | "upi" | null;
  collected_by: string | null;
  collector_name: string;
  collected_at: string | null;
  status: string;
  reference: string | null;
  /** The payment is for a test order. */
  is_test: boolean;
};

export type OpsPaymentTotals = {
  all: number;
  cash: number;
  upi: number;
  gateway: number;
  count: number;
};

export type OpsPendingCancellation = {
  id: string;
  order_no: string;
  consignee_name: string | null;
  requested_at: string;
  reason: string | null;
  is_test: boolean;
};

function addCalendarDays(ymd: string, days: number): string {
  const [year, month, day] = ymd.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function startIsoForRange(range: OpsPaymentRange): string {
  const today = nowInIst().date;
  if (range === "7d") return startOfIstDayIso(addCalendarDays(today, -6));
  return startOfIstDayIso(today);
}

function threeWayTotals(payments: OpsPaymentRow[]): OpsPaymentTotals {
  let all = 0;
  let cash = 0;
  let upi = 0;
  let gateway = 0;
  for (const payment of payments) {
    all += payment.amount;
    if (payment.collection_mode === "cash") cash += payment.amount;
    else if (payment.collection_mode === "upi") upi += payment.amount;
    else if (payment.collection_mode == null && payment.method === "pay_now") {
      gateway += payment.amount;
    }
  }
  return { all, cash, upi, gateway, count: payments.length };
}

/**
 * Ops-wide payment ledger. No collected_by filter — cash, UPI, and gateway
 * all appear. Window is IST today or the last 7 IST days.
 *
 * `limit` defaults to 500 for the ledger/dashboard. Pass `null` for export
 * (omit `.limit()`). If payments ever exceed PostgREST max-rows (~1000),
 * paginate with `.range()` — not needed at current volume (~24 rows).
 */
export async function listOpsPayments(
  range: OpsPaymentRange,
  opts?: { limit?: number | null; testOnly?: boolean }
): Promise<{ payments: OpsPaymentRow[]; totals: OpsPaymentTotals } | null> {
  const client = getSupabaseClient();
  if (!client) return null;

  const startIso = startIsoForRange(range);
  const limit = opts?.limit === undefined ? 500 : opts.limit;
  let query = client
    .from("payments")
    .select(
      "id, txn_id, order_id, amount, currency, method, collection_mode, collected_by, collected_at, status, reference, orders(order_no, metadata)"
    )
    .gte("collected_at", startIso)
    .order("collected_at", { ascending: false });

  if (limit != null) {
    query = query.limit(limit);
  }

  const { data, error } = await query;

  if (error) {
    logSupabaseError("listOpsPayments", error);
    return null;
  }

  const raw = (data ?? []) as Array<Record<string, unknown>>;
  const collectorIds = raw
    .map((row) => row.collected_by)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  const contacts = await getUserContactsByIds(collectorIds);

  const payments: OpsPaymentRow[] = raw.map((row) => {
    const collectedBy = (row.collected_by as string | null) ?? null;
    const named = collectedBy ? contacts.get(collectedBy)?.full_name?.trim() : null;
    const embedded = row.orders as
      | { order_no?: string; metadata?: unknown }
      | { order_no?: string; metadata?: unknown }[]
      | null;
    const embeddedOrder = Array.isArray(embedded) ? embedded[0] : embedded;
    const orderNo = embeddedOrder?.order_no ?? null;
    const mode = row.collection_mode;
    return {
      id: String(row.id),
      txn_id: (row.txn_id as string | null) ?? null,
      order_id: String(row.order_id),
      order_no: orderNo ?? null,
      amount: Number(row.amount),
      currency: String(row.currency ?? "INR"),
      method: String(row.method),
      collection_mode: mode === "cash" || mode === "upi" ? mode : null,
      collected_by: collectedBy,
      collector_name: collectedBy ? named || "Staff" : "Online",
      collected_at: (row.collected_at as string | null) ?? null,
      status: String(row.status),
      reference: (row.reference as string | null) ?? null,
      is_test: isTestOrderMetadata(embeddedOrder?.metadata),
    };
  });

  // Test orders' money and live orders' money never share a total.
  const testOnly = opts?.testOnly === true;
  const shown = payments.filter((p) => p.is_test === testOnly);
  return { payments: shown, totals: threeWayTotals(shown) };
}

export type OpsOrdersExportParams = {
  section: OpsBoardSection;
  filters: OpsBoardFilters;
  query: string;
  sort: OpsBoardSort;
};

/**
 * Uncapped board export. Section gate runs in PostgREST (paginated); search /
 * COD / IST windows / assignment / stage / payment / sort run in JS via
 * applyOpsBoardQuery so they cannot drift from the client board.
 */
export async function listOpsOrdersForExport(
  params: OpsOrdersExportParams
): Promise<OpsBoardOrder[] | null> {
  const client = getSupabaseClient();
  if (!client) return null;

  const rawRows: Record<string, unknown>[] = [];
  let from = 0;

  for (;;) {
    let query = client
      .from("orders")
      .select(BOARD_COLUMNS)
      .order("created_at", { ascending: false })
      .range(from, from + EXPORT_PAGE_SIZE - 1);

    if (params.section === "pickups") {
      query = query
        .eq("pickup_request", 1)
        .neq("status", "dispatched")
        .neq("status", "cancelled");
    } else if (params.section === "dropoffs") {
      query = query
        .eq("pickup_request", 2)
        .neq("status", "dispatched")
        .neq("status", "cancelled");
    } else {
      query = query.eq("status", "dispatched");
    }

    const { data, error } = await query;
    if (error) {
      logSupabaseError("listOpsOrdersForExport", error);
      return null;
    }

    const page = (data ?? []) as Record<string, unknown>[];
    rawRows.push(...page);
    if (page.length < EXPORT_PAGE_SIZE) break;
    from += EXPORT_PAGE_SIZE;
  }

  const mapped = await withBoardNames(rawRows.map((row) => mapBoardRow(row)));
  const config = filterConfigForSection(params.section);
  return applyOpsBoardQuery(mapped, {
    filters: params.filters,
    config,
    query: params.query,
    sort: params.sort,
  });
}

/**
 * Open cancellation requests. SQL only checks that a request blob exists and
 * the order is not already cancelled; pending vs rejected is cancellationState
 * (absent metadata status counts as pending).
 */
export async function listPendingCancellationsForOps(): Promise<{
  cancellations: OpsPendingCancellation[];
  count: number;
} | null> {
  const client = getSupabaseClient();
  if (!client) return null;

  const { data, error } = await client
    .from("orders")
    .select("id, order_no, user_id, status, consignee, metadata, created_at, updated_at")
    .not("metadata->cancellation_request", "is", null)
    .neq("status", "cancelled")
    .order("updated_at", { ascending: false })
    .limit(200);

  if (error) {
    logSupabaseError("listPendingCancellationsForOps", error);
    return null;
  }

  const pending = (data ?? [])
    .map((row) => toOrder(row as unknown as OrderRow & { metadata?: unknown }))
    .filter((order) => cancellationState(order) === "pending")
    .map((order) => {
      const request = readCancellationRequest(order);
      return {
        id: order.id,
        order_no: order.order_no,
        consignee_name: consigneeField(order.consignee, ["name", "full_name"]),
        requested_at: request?.requested_at ?? order.updated_at,
        reason: request?.reason ?? null,
        is_test: isTestOrderMetadata(order.metadata),
      };
    })
    .sort((a, b) => (a.requested_at < b.requested_at ? 1 : -1))
    .slice(0, 50);

  return { cancellations: pending, count: pending.length };
}
