/**
 * Whether this build can order at all. It can't: the checkout isn't ready for real money yet
 * (see README "Ordering is switched off"), so the app is for browsing, and "Buy on your phone"
 * hands over to the marketplace's own website.
 *
 * Off, the dispatcher and the relay publisher both refuse to send anything, no phone signer is
 * connected, and the cart, checkout, orders and account screens aren't reachable. There is no
 * setting for it: only a developer's build can turn it on (see vite.config.ts).
 */
export const ORDERING: boolean = __ORDERING__;

export class OrderingOffError extends Error {
  constructor() { super('Ordering is switched off in this version. Nothing was sent.'); }
}
