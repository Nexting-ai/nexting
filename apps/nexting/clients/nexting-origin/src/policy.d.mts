export declare const NEXTING_HOSTS: readonly string[];
export declare const PINS: ReadonlyArray<{ readonly id: string; readonly spki: string }>;
export declare function isNextingHost(host: unknown): boolean;
export declare function pinMatches(spkiHexList: readonly string[] | null | undefined): boolean;
