import { WINDOW_CATALOGS } from "../../src/lib/l10n/windows/catalogs.generated";
import { createDesktopLookup } from "./desktop-lookup";

export const windowI18n = createDesktopLookup(WINDOW_CATALOGS);
