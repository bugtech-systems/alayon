// Response shapes of the alayon-pos-ai API that the Studio relies on.
// Parsed with zod at the edge so a changed API fails loudly in one place.
import { z } from 'zod';

/** Studio roles issued by the API (api/src/auth/middleware.js STAFF_ROLES). */
export const StudioRole = z.enum(['owner', 'manager', 'trainer', 'cashier']);
export type StudioRole = z.infer<typeof StudioRole>;

/** POS business types (alayon-pos prisma enum BusinessType). */
export const BusinessType = z.enum([
  'RETAIL', 'PHARMACY', 'RESTAURANT', 'WATER_REFILLING', 'LPG_REFILLING', 'LAUNDRY', 'WHOLESALE', 'SERVICES',
]);
export type BusinessType = z.infer<typeof BusinessType>;

/** A POS store as the API lists it, with the AI tenant that serves it. */
export const Store = z.object({
  id: z.string().nullable(),
  slug: z.string().nullable().optional(),
  name: z.string(),
  type: z.string().nullable().optional(),
  role: z.string().nullable().optional(),
  ai_role: z.string().nullable().optional(),
  active: z.boolean().optional(),
  tenant_id: z.string().nullable(),
  provisioned: z.boolean().optional(),
});
export type Store = z.infer<typeof Store>;

export const SessionUser = z.object({
  id: z.string(),
  username: z.string().nullable().optional(),
  email: z.string().nullable().optional(),
  role: z.string(),
  tenant_id: z.string().nullable(),
  auth: z.literal('pos').optional(),
  pos_store_id: z.string().nullable().optional(),
});
export type SessionUser = z.infer<typeof SessionUser>;

/** POST /auth/pos-login and POST /auth/switch (POS users). */
export const PosSessionResponse = z.object({
  ok: z.literal(true),
  token: z.string().min(10),
  user: SessionUser,
  stores: z.array(Store).optional(),
});
export type PosSessionResponse = z.infer<typeof PosSessionResponse>;

/** GET /auth/stores */
export const StoresResponse = z.object({
  ok: z.literal(true),
  current_tenant: z.string().nullable(),
  stores: z.array(Store),
});

/** GET /auth/me */
export const MeResponse = z.object({ ok: z.literal(true), user: SessionUser.passthrough() });

/** Every API error body: { ok: false, error }. */
export const ApiErrorBody = z.object({ ok: z.literal(false).optional(), error: z.string().optional() }).passthrough();
