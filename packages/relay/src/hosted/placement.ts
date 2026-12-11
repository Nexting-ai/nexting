// Where a computer's connections are served. The first deployment is one
// process; every computer is "local". A later multi-process deployment keeps
// the same stable origin and moves computers between processes behind it
// (phones and computers simply reconnect), so pairing never changes.
export type Placement = { cell: "local" };
export function placementFor(_computerId: string): Placement { return { cell: "local" }; }
