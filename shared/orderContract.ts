/**
 * M0 item 3 — the shared order vocabulary.
 *
 * Imported by both server and client. Nothing in here may import from
 * `server/` or `client/`, and nothing here may touch the database or the
 * network: it is types plus pure functions, so both lanes can compile against
 * it independently.
 *
 * The status vocabulary is frozen. No additions without both developers
 * agreeing — see docs/final-phase/markdowns/final-phase-modules.md §3.
 */

// ── Status ────────────────────────────────────────────────────────────────

/**
 * Pickup path:   pickup_requested → agent_accepted → out_for_pickup
 *                  → picked_up → received_at_hub
 * Drop-off path: awaiting_dropoff → received_at_hub
 * Both, at hub:  received_at_hub → weighed → settled → ready_for_docket
 *                  → dispatched
 * Plus `cancelled` from most states.
 */
export type OrderStatus =
  | 'pickup_requested'
  | 'agent_accepted'
  | 'out_for_pickup'
  | 'picked_up'
  | 'awaiting_dropoff'
  | 'received_at_hub'
  | 'weighed'
  | 'settled'
  | 'ready_for_docket'
  | 'dispatched'
  | 'cancelled';

/** Runtime companion to `OrderStatus` — mirrors the DB CHECK constraint. */
export const ORDER_STATUSES: readonly OrderStatus[] = [
  'pickup_requested',
  'agent_accepted',
  'out_for_pickup',
  'picked_up',
  'awaiting_dropoff',
  'received_at_hub',
  'weighed',
  'settled',
  'ready_for_docket',
  'dispatched',
  'cancelled',
] as const;

export function isOrderStatus(value: unknown): value is OrderStatus {
  return typeof value === 'string' && (ORDER_STATUSES as readonly string[]).includes(value);
}

// ── Roles ─────────────────────────────────────────────────────────────────

export type Role =
  | 'customer'
  | 'agent'
  | 'admin'
  | 'super_admin'
  | 'branch_manager'
  | 'customer_support'
  | 'accounts'
  | 'kyc_reviewer'
  | 'accounts_kyc';

export const ROLES: readonly Role[] = [
  'customer',
  'agent',
  'admin',
  'super_admin',
  'branch_manager',
  'customer_support',
  'accounts',
  'kyc_reviewer',
  'accounts_kyc',
] as const;

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

/**
 * Anything ops can do, super_admin can do, and so can a branch manager for
 * their own city (the city check is the route's, not this table's). Kept as a
 * helper rather than baked into each transition row so the roles that move
 * orders change in one place. Note this is *not* a general hierarchy — an
 * admin is not an agent, because ops must never claim a pickup on an agent's
 * behalf (§1). Customer support, accounts and KYC reviewers (and accounts_kyc) match no row:
 * they see orders but never move them (shared/staffAccess.ts).
 */
export function roleSatisfies(callerRole: Role, requiredRole: Role): boolean {
  if (callerRole === requiredRole) return true;
  return requiredRole === 'admin' && (callerRole === 'super_admin' || callerRole === 'branch_manager');
}

// ── Payment ───────────────────────────────────────────────────────────────

export type PaymentMethod = 'pay_now' | 'pay_at_pickup' | 'pay_at_dropoff' | 'cod';

export type PaymentStatus = 'pending' | 'paid' | 'partially_paid' | 'refund_due' | 'failed';

// ── Order ─────────────────────────────────────────────────────────────────

/**
 * The order as both lanes see it. Field names match the `orders` columns
 * one-for-one so a row can be handed across without a mapping layer.
 *
 * Fulfilment columns are nullable because A3 never writes them — see the
 * column-partition table in §4.
 */
export interface Order {
  id: string;
  order_no: string;
  /**
   * The account that booked. **Null on a guest booking** — an order placed
   * against a verified phone number by someone who never opened an account.
   * Read `guest_phone` / `guest_name` for those, or call `orderContact` below,
   * which answers for both kinds without the caller having to know which it is.
   */
  user_id: string | null;
  /**
   * The staging ref a guest's identity documents were produced under — the
   * same uuid the signup flow calls signup_ref. Null for an account booking.
   * Kept after a claim, as the record of how the order arrived.
   */
  guest_ref?: string | null;
  guest_name?: string | null;
  guest_email?: string | null;
  guest_phone?: string | null;
  status: OrderStatus;

  // [A3] booking
  /** ITD's convention: 1 = pickup, 2 = drop-off. */
  pickup_request: 1 | 2;
  pickup_date: string | null;
  origin_address_id: string | null;
  consignee: unknown;
  items: unknown;
  booked_weight: number | null;
  quoted_amount: number | null;
  /**
   * The customer asked us to pack the parcel. Nothing about it is priced at
   * booking — packaging cost, where it applies, lands in `final_amount` at the
   * hub like every other reprice. It is here so the agent knows to carry
   * material before they leave, and ops knows to pack at the counter.
   */
  packaging_required: boolean;
  payment_method: PaymentMethod;
  payment_status: PaymentStatus;
  is_cod: boolean;

  // [fulfilment] M2/M3/M5/A5
  agent_id: string | null;
  actual_weight: number | null;
  final_amount: number | null;
  awb_no: string | null;

  metadata?: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
}

// ── Actions ───────────────────────────────────────────────────────────────

/**
 * Every lifecycle verb, for every role and surface. One endpoint consumes
 * these: POST /api/orders/:id/actions.
 */
export type Action =
  // agent (A5)
  | 'claim'
  | 'start_pickup'
  // agent — hands an assigned pickup back to the branch before setting off.
  // Not a cancellation of the order: it returns to unassigned for the branch
  // head to give to someone else.
  | 'release_pickup'
  | 'mark_picked_up'
  | 'mark_received_at_hub'
  // collection — agent at the door (A5), ops at the counter (M3)
  | 'collect_payment'
  // ops (M2/M3/M5)
  | 'mark_received_dropoff'
  // ops — complete an OTP-gated handover without the code. The customer's
  // phone is dead, the agent is at the door, and the parcel must not be
  // stranded for it. Always audited.
  | 'override_handover'
  | 'weigh'
  | 'settle'
  | 'generate_docket'
  // ops — the other way out of `settled`, for an order whose docket was filed
  // at booking on the customer's own ITD credential. Same destination as
  // `generate_docket`, no ITD call: there is nothing left to file. The two are
  // guarded on `awb_no` being null and not-null respectively, so exactly one
  // is ever offered.
  | 'mark_dispatched'
  // ops — file the real ITD docket again after a failure (server/docketFiling.ts).
  // Does not move the order.
  | 'retry_docket'
  // ops — for a customer with no ITD login of their own: ops files the docket
  // in ITD's portal and enters the AWB here. Same destination as
  // `generate_docket`.
  | 'record_awb'
  // customer — asks; does not decide. See `cancel` below.
  | 'request_cancellation'
  // ops — the other half of the decision. `cancel` approves a request;
  // this declines it and leaves the order running.
  | 'reject_cancellation'
  // ops only. A customer cannot cancel their own order: the parcel may already
  // be routed, an agent may be en route, and money may have moved. They raise a
  // request and ops acts on it.
  | 'cancel';

/**
 * One entry per button the caller may legally press right now. The server
 * computes these; the UI renders one control per entry and holds no copy of
 * the state machine itself. That is what lets either developer add or rename
 * a transition without touching the other's code.
 */
export interface AvailableAction {
  action: Action;
  label: string;
  /** True when the action needs input (a weight, an amount) before it fires. */
  requiresPayload?: boolean;
}

// ── Cancellation requests ─────────────────────────────────────────────────

/**
 * A customer asking for their order to be cancelled.
 *
 * Lives in `orders.metadata.cancellation_request` — the escape hatch §4 keeps
 * for exactly this, and the same place A4 keeps its gateway ids. No column,
 * because `orders` is column-partitioned between the two lanes and a request is
 * neither a booking fact nor a fulfilment fact: it is a message from the
 * customer to ops, and it stops mattering the moment ops acts.
 *
 * The request never moves the order. `status` still says `agent_accepted`
 * because the agent is still expected to collect the parcel until ops says
 * otherwise — a pending request is not a cancelled order, and treating it as
 * one is how a customer ends up with a parcel nobody came for.
 */
export interface CancellationRequest {
  /** ISO instant the customer asked. */
  requested_at: string;
  /** `itd_users.id` of the customer who asked. */
  requested_by: string;
  /** Free text, or null when they gave no reason. */
  reason: string | null;
  /**
   * Where ops has got to. Absent on rows written before decisions existed,
   * which `cancellationState` reads as still pending — the safe direction,
   * since an undecided request is exactly what those rows were.
   */
  status?: CancellationRequestStatus;
  decided_at?: string | null;
  /** `itd_users.id` of the ops user who approved or declined. */
  decided_by?: string | null;
  /** Why ops declined. The customer reads this, so it is never an id or a code. */
  decision_note?: string | null;
}

export type CancellationRequestStatus = 'pending' | 'approved' | 'rejected';

/**
 * Where an order stands on cancellation, as one value the UI can switch on.
 *
 * `approved` is derived from `status === 'cancelled'` rather than trusted from
 * metadata: the order row is the truth about whether an order is cancelled, and
 * a metadata blob that disagreed with it would be a bug that showed the
 * customer a cancelled parcel still coming, or the reverse.
 */
export type CancellationState = 'none' | 'pending' | 'approved' | 'rejected';

function isCancellationRequest(value: unknown): value is CancellationRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return typeof r.requested_at === 'string' && typeof r.requested_by === 'string';
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

export function readCancellationRequest(
  order: Pick<Order, 'metadata'>
): CancellationRequest | null {
  const raw = order.metadata?.cancellation_request;
  if (!isCancellationRequest(raw)) return null;
  return {
    requested_at: raw.requested_at,
    requested_by: raw.requested_by,
    reason: optionalString(raw.reason),
    status: raw.status === 'approved' || raw.status === 'rejected' ? raw.status : 'pending',
    decided_at: optionalString(raw.decided_at),
    decided_by: optionalString(raw.decided_by),
    decision_note: optionalString(raw.decision_note),
  };
}

export function cancellationState(
  order: Pick<Order, 'metadata' | 'status'>
): CancellationState {
  if (order.status === 'cancelled') {
    // Cancelled with no request behind it — ops acted on a phone call. Still
    // an approved cancellation as far as anyone reading the order is concerned.
    return 'approved';
  }
  const request = readCancellationRequest(order);
  if (!request) return 'none';
  return request.status === 'rejected' ? 'rejected' : 'pending';
}

/**
 * A request still waiting on ops.
 *
 * Guards the customer's request button (no asking twice) and ops' decision
 * buttons (nothing to decide without an open request).
 */
export function hasOpenCancellationRequest(order: Pick<Order, 'metadata' | 'status'>): boolean {
  return cancellationState(order) === 'pending';
}

// ── Agent cancelled a pickup ───────────────────────────────────────────────

/**
 * An agent's cancellation, as `metadata.agent_cancellation`.
 *
 * Only possible before the parcel is collected: the pickup goes back to
 * unassigned and the branch gives it to someone else. Ops needs to know it
 * happened, and at which step — that is `from_status`.
 */
export interface AgentCancellation {
  at: string;
  /** `users.id` of the agent who cancelled. */
  agent_id: string;
  /** The order's status when the agent cancelled. */
  from_status: OrderStatus;
}

export function readAgentCancellation(
  order: Pick<Order, 'metadata'>
): AgentCancellation | null {
  const raw = order.metadata?.agent_cancellation;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.at !== 'string' || typeof r.agent_id !== 'string' || typeof r.from_status !== 'string') {
    return null;
  }
  return {
    at: r.at,
    agent_id: r.agent_id,
    from_status: r.from_status as OrderStatus,
  };
}

/**
 * The agent's cancellation still needs someone to act on it.
 *
 * Derived from where the order is now rather than stored as a flag, so nobody
 * has to remember to clear it: done with once the pickup has a new agent (or
 * ops cancels the order).
 */
export function openAgentCancellation(
  order: Pick<Order, 'metadata' | 'status' | 'agent_id'>
): AgentCancellation | null {
  const c = readAgentCancellation(order);
  if (!c) return null;
  return order.status === 'pickup_requested' && !order.agent_id ? c : null;
}

// ── Customer-facing derivation (M6 owns the fan-out; this is the mapping) ──

/**
 * Internal status → the phrase the customer reads. The customer never sees
 * `weighed`, `settled` or `ready_for_docket`: between arriving at the hub and
 * being dispatched their view deliberately sits still, so all three resolve
 * to the same "Arrived at Bombino hub" the parcel already showed.
 */
const CUSTOMER_STATUS: Record<OrderStatus, string> = {
  pickup_requested: 'Pickup requested',
  awaiting_dropoff: 'Awaiting drop-off',
  agent_accepted: 'Pickup confirmed',
  out_for_pickup: 'Agent on the way',
  picked_up: 'Parcel picked up',
  received_at_hub: 'Arrived at Bombino hub',
  // Internal — no visible change. Not a bug: see §2 of roles-and-flows.
  weighed: 'Arrived at Bombino hub',
  settled: 'Arrived at Bombino hub',
  ready_for_docket: 'Arrived at Bombino hub',
  dispatched: 'In transit',
  cancelled: 'Cancelled',
};

/**
 * The same mapping, keyed by a bare status.
 *
 * The list screens hold an order row, not a whole `Order` — `GET /api/orders`
 * returns a narrower projection than the detail endpoint. Without this they
 * were reaching for their own label table and printing `weighed` / `settled`
 * to the customer, which is precisely what `CUSTOMER_STATUS` exists to stop.
 * One vocabulary, two call shapes.
 */
export function customerStatusForStatus(status: string): string {
  return CUSTOMER_STATUS[status as OrderStatus] ?? 'Processing';
}

export function deriveCustomerStatus(order: Order): string {
  return customerStatusForStatus(order.status);
}

/**
 * Statuses the order row never moves out of. Nothing more will happen to it in
 * our database: `dispatched` hands the parcel to ITD (tracking continues under
 * the AWB, not here) and `cancelled` is the end of the road.
 *
 * Read by the client to stop polling. Never use it as an authorisation check —
 * the legal transitions live in `server/orderLifecycle.ts` and only there.
 */
export const TERMINAL_ORDER_STATUSES: readonly OrderStatus[] = [
  'dispatched',
  'cancelled',
] as const;

export function isTerminalOrderStatus(status: string): boolean {
  return (TERMINAL_ORDER_STATUSES as readonly string[]).includes(status);
}

/**
 * Statuses that produce no customer-visible change and must fire no
 * notification. M6 reads this to stay silent.
 */
export const INTERNAL_ONLY_STATUSES: readonly OrderStatus[] = [
  'weighed',
  'settled',
  'ready_for_docket',
] as const;

export function isInternalOnlyStatus(status: OrderStatus): boolean {
  return (INTERNAL_ONLY_STATUSES as readonly string[]).includes(status);
}

// ── Payment gate ──────────────────────────────────────────────────────────

/**
 * The single helper both lanes use to answer "may this order advance toward a
 * docket?".
 *
 * `payment_status` is recomputed from the payments held against the amount due
 * on every money event, the reweigh included (`reconcilePaymentStatus` in
 * server/paymentsDb.ts), so this only has to read it:
 *
 *   · COD passes by design and must never block a docket (§4, Flow C).
 *   · `paid` — what we hold covers what is due.
 *   · `refund_due` — we hold more than is due (weighed lighter, Flow D). The
 *     refund is flagged for accounts and the order settles and ships.
 *   · Anything else — pending, partially paid, failed — is money still owed.
 */
export function isPaymentSatisfied(order: Order): boolean {
  if (order.is_cod || order.payment_method === 'cod') return true;
  return order.payment_status === 'paid' || order.payment_status === 'refund_due';
}

/**
 * Who to contact about this order, whoever booked it.
 *
 * A guest order has no account behind it, so everything that used to reach for
 * `user_id` — a WhatsApp message, an in-app notification, an ownership check —
 * needs to ask this instead. `userId` is null for a guest, and callers that can
 * only act on an account (writing a row to `notifications`, say) should treat
 * that as "nothing to do" rather than as an error.
 *
 * `phone` is present either way: for an account order it is not carried on the
 * order and has to be looked up, so this returns null and the caller falls back
 * to its own lookup; for a guest it is the verified number that authorised the
 * booking.
 */
export function orderContact(order: Pick<Order, 'user_id' | 'guest_phone' | 'guest_name'>): {
  userId: string | null;
  guestPhone: string | null;
  name: string | null;
  isGuest: boolean;
} {
  const isGuest = order.user_id === null || order.user_id === undefined;
  return {
    userId: order.user_id ?? null,
    guestPhone: isGuest ? order.guest_phone ?? null : null,
    name: order.guest_name ?? null,
    isGuest,
  };
}

/** A guest booking: no account behind it, only a verified number. */
export function isGuestOrder(order: Pick<Order, 'user_id'>): boolean {
  return order.user_id === null || order.user_id === undefined;
}
