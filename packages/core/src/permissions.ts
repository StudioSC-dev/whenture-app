/**
 * Trip permissions: one deny-by-default policy shared by the API, the phone sync rules and
 * (later) the Swift app. Pure functions, no I/O.
 *
 * The caller passes facts it loaded itself (the signed-in user, their membership row for the
 * target trip, a verified share link), never claims from the client. Every value is still
 * checked at runtime: an unknown action, an unknown role, an empty id or a missing fact grants
 * nothing.
 */

/** Every action the policy knows. Anything else is denied with `unknown_action`. */
export const ACTIONS = Object.freeze([
  "trip.view",
  "plan.edit",
  "suggestion.decide",
  "suggestion.create",
  "comment.create",
  "attendance.set",
  "members.manage",
  "document.view",
  "dietary.view",
  "preferences.view",
  "settings.view",
] as const);
export type Action = (typeof ACTIONS)[number];

/** Trip roles, as in the `trip_role` database enum. */
export const ROLES = Object.freeze(["admin", "co_admin", "traveler", "viewer"] as const);
export type Role = (typeof ROLES)[number];

/** Why a request was denied. */
export const DENY_REASONS = Object.freeze(["unknown_action", "no_applicable_allow_rule"] as const);
export type DenyReason = (typeof DENY_REASONS)[number];

/** Document kinds, as in the `document_kind` database enum. */
export const DOCUMENT_KINDS = Object.freeze([
  "passport",
  "visa",
  "ticket",
  "boarding_pass",
  "hotel",
  "insurance",
  "receipt",
  "itinerary",
  "other",
] as const);
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

/** Document sensitivity, as in the `sensitivity` database enum. */
export const SENSITIVITIES = Object.freeze(["normal", "sensitive"] as const);
export type Sensitivity = (typeof SENSITIVITIES)[number];

/** Roles that see a trip's sensitive documents (besides each document's owner). */
export const SENSITIVE_DOCUMENT_ROLES = Object.freeze(["admin", "co_admin"] as const);

/** How the policy classifies a document; see `classifyDocument`. */
export const DOCUMENT_CLASSES = Object.freeze(["sensitive", "normal", "unclassified"] as const);
export type DocumentClass = (typeof DOCUMENT_CLASSES)[number];

/** Document kinds that are sensitive whatever their `sensitivity` column says. */
const ALWAYS_SENSITIVE_KINDS: readonly string[] = Object.freeze(["passport", "visa"]);

const ANY_ROLE: readonly Role[] = ROLES;
const ADMINS: readonly Role[] = Object.freeze(["admin", "co_admin"]);
const CONTRIBUTORS: readonly Role[] = Object.freeze(["admin", "co_admin", "traveler"]);

/** The person asking, as loaded by the caller. */
export interface Actor {
  /** The signed-in user, or null for an anonymous share-link visitor. */
  readonly userId: string | null;
  /** The actor's `trip_member` row for the target trip, if any. `role` is checked against `ROLES`. */
  readonly membership: { readonly tripId: string; readonly role: string } | null;
  /** A verified, unexpired share link the request came through, if any. */
  readonly shareLink: { readonly tripId: string } | null;
}

/** The row being acted on, as loaded by the caller. */
export interface Target {
  /** The row's trip, or null for a personal row. */
  readonly tripId: string | null;
  /** Documents: the owner, or null for a document shared with the trip. */
  readonly ownerUserId?: string | null | undefined;
  /** Per-user rows (attendance, dietary needs, preferences, settings): whose row it is. */
  readonly userId?: string | null | undefined;
  /** Documents: `document.kind`. */
  readonly kind?: string | undefined;
  /** Documents: `document.sensitivity`. */
  readonly sensitivity?: string | undefined;
}

export type Decision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: DenyReason };

const ALLOW: Decision = Object.freeze({ allowed: true });
const DENY_UNKNOWN_ACTION: Decision = Object.freeze({
  allowed: false,
  reason: "unknown_action",
});
const DENY_NO_RULE: Decision = Object.freeze({
  allowed: false,
  reason: "no_applicable_allow_rule",
});

export function isAction(value: unknown): value is Action {
  return typeof value === "string" && (ACTIONS as readonly string[]).includes(value);
}

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

/** A usable id: a non-empty string. Null, undefined and "" never match anything. */
function isId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * Classifies a document from its `kind` and `sensitivity`:
 * - `sensitive`: kind `passport` or `visa` (whatever `sensitivity` says), or `sensitivity` exactly
 *   `sensitive`. The owner and `SENSITIVE_DOCUMENT_ROLES` of its trip see it.
 * - `normal`: a known kind other than `passport` or `visa`, with `sensitivity` exactly `normal`.
 *   Shared with the trip, every member sees it; personal, only its owner.
 * - `unclassified`: anything else (a missing or unknown kind or sensitivity). No membership
 *   grant applies: only its owner sees it, so a trip-shared one is shown to no member.
 */
export function classifyDocument(document: {
  readonly kind?: string | undefined;
  readonly sensitivity?: string | undefined;
}): DocumentClass {
  const { kind, sensitivity } = document;
  if (kind !== undefined && ALWAYS_SENSITIVE_KINDS.includes(kind)) return "sensitive";
  if (sensitivity === "sensitive") return "sensitive";
  if (
    sensitivity === "normal" &&
    kind !== undefined &&
    (DOCUMENT_KINDS as readonly string[]).includes(kind)
  ) {
    return "normal";
  }
  return "unclassified";
}

/**
 * True only for an explicitly sensitive document: kind `passport` or `visa`, or `sensitivity`
 * exactly `sensitive`. These are the only documents someone else owns that
 * `SENSITIVE_DOCUMENT_ROLES` may see. An unknown kind or sensitivity returns false: such a
 * document is unclassified, which is neither sensitive nor normal (`classifyDocument`), so false
 * here never means "visible to every member".
 */
export function isSensitiveDocument(document: {
  readonly kind: string;
  readonly sensitivity: string;
}): boolean {
  return classifyDocument(document) === "sensitive";
}

/* Grants. Each one is checked on its own; a request is allowed only if one of them applies. */

/**
 * Membership grant: a signed-in actor (non-empty `userId`) with a known role from `roles`, on a
 * non-null target trip equal to the membership's trip. An anonymous actor has no membership.
 */
function viaMembership(actor: Actor, target: Target, roles: readonly Role[]): boolean {
  const membership = actor.membership;
  if (!membership || !isId(actor.userId)) return false;
  if (!isId(target.tripId) || membership.tripId !== target.tripId) return false;
  return isRole(membership.role) && roles.includes(membership.role);
}

/** Share-link grant: a non-null target trip equal to the link's trip. */
function viaShareLink(actor: Actor, target: Target): boolean {
  const link = actor.shareLink;
  if (!link) return false;
  return isId(target.tripId) && link.tripId === target.tripId;
}

/** Ownership or self grant: a non-null actor user equal to the given target id. Ignores the trip. */
function isSelf(actor: Actor, id: string | null | undefined): boolean {
  return isId(actor.userId) && isId(id) && actor.userId === id;
}

function documentView(actor: Actor, target: Target): boolean {
  const owner = isSelf(actor, target.ownerUserId);
  const sharedWithTrip = target.ownerUserId === null;
  switch (classifyDocument(target)) {
    case "sensitive":
      // Owner, plus admins and co-admins of the document's trip.
      return owner || viaMembership(actor, target, SENSITIVE_DOCUMENT_ROLES);
    case "normal":
      // Shared with the trip: any member of its trip, never a share link. Personal: its owner.
      return sharedWithTrip ? viaMembership(actor, target, ANY_ROLE) : owner;
    case "unclassified":
      // No membership rule applies until the document is classified: only its verified owner
      // sees it. A trip-shared one (no owner) is shown to no one, whatever their role.
      return owner;
  }
}

/** A target carrying document facts: `trip.view` never covers it; documents use `document.view`. */
function isDocumentTarget(target: Target): boolean {
  return (
    target.ownerUserId !== undefined ||
    target.kind !== undefined ||
    target.sensitivity !== undefined
  );
}

type Rule = (actor: Actor, target: Target) => boolean;

/** The rule table: one entry per action. */
const RULES: { readonly [A in Action]: Rule } = Object.freeze({
  // General trip-shared rows only.
  "trip.view": (actor, target) =>
    !isDocumentTarget(target) &&
    (viaMembership(actor, target, ANY_ROLE) || viaShareLink(actor, target)),
  "plan.edit": (actor, target) => viaMembership(actor, target, ADMINS),
  "suggestion.decide": (actor, target) => viaMembership(actor, target, ADMINS),
  "suggestion.create": (actor, target) => viaMembership(actor, target, CONTRIBUTORS),
  "comment.create": (actor, target) => viaMembership(actor, target, CONTRIBUTORS),
  // A role on the trip and the actor's own attendance: both are required.
  "attendance.set": (actor, target) =>
    viaMembership(actor, target, CONTRIBUTORS) && isSelf(actor, target.userId),
  "members.manage": (actor, target) => viaMembership(actor, target, ADMINS),
  "document.view": documentView,
  // The caller has verified that the target user is a member of `target.tripId`.
  "dietary.view": (actor, target) =>
    isSelf(actor, target.userId) || (isId(target.userId) && viaMembership(actor, target, ADMINS)),
  "preferences.view": (actor, target) => isSelf(actor, target.userId),
  "settings.view": (actor, target) => isSelf(actor, target.userId),
});

/**
 * Decide whether `actor` may perform `action` on `target`. Deny by default: an action outside
 * `ACTIONS` is `unknown_action`; any other request without an applicable allow rule is
 * `no_applicable_allow_rule`.
 */
export function decide(actor: Actor, action: string, target: Target): Decision {
  if (!isAction(action)) return DENY_UNKNOWN_ACTION;
  return RULES[action](actor, target) ? ALLOW : DENY_NO_RULE;
}
