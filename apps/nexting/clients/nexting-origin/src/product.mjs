/** What ties the dial plan to one service. Each product has its own copy of this file. */

/** Hosts that use the verified dial plan. The first one is the main host.
 * These placeholders never resolve. Put your own hosts here. */
export const NEXTING_HOSTS = ["api.selfhost.invalid", "bridge.selfhost.invalid"];

/** Path on the main host that takes reports about rejected addresses.
 * Without one nothing is recorded and nothing is sent. */
export const ORIGIN_REPORT_PATH = undefined;
