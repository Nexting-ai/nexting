import { createRoot } from "react-dom/client"
import DesktopAppearance from "./app/DesktopAppearance"
import { applyDesktopPreferences, readDesktopPreferences } from "./lib/preferences"
import App from "./community/App"
import "./styles.css"
import "./app/themes.css"
import "./app/workspace.css"
import "./features/next-hub/next-hub-styles.css"
import "./features/workspace/workspace-right-sidebar.css"
import "./community/community.css"

applyDesktopPreferences(readDesktopPreferences())
createRoot(document.getElementById("root")!).render(<DesktopAppearance publishLocale><App/></DesktopAppearance>)
