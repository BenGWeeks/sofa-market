/**
 * What this build can do that publishes anything. Ordering is off (./ordering, set by the build).
 * Follow is on (Ben asked for it): Follow and Unfollow a shop, one change to the signed-in
 * person's public follow list (kind 3), made to the newest list the relays hold, confirmed on the
 * TV and signed on the phone (see follow/change.ts). It is a constant in the code, so nothing at
 * run time (no .env, no storage, no link) can switch it, and `npm run check` scans the built page
 * to be sure Follow is in it and ordering still isn't (scripts/check-build.ts).
 */
export const FOLLOWING = true as boolean;
