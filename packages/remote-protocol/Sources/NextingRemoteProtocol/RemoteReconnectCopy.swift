public enum RemoteReconnectCopy {
    public static func progress(
        attempt: Int,
        maximum: Int,
        chinese: Bool
    ) -> String {
        chinese
            ? "尚未建立直连，正在继续尝试…"
            : "Direct connection not established yet. Still trying…"
    }

    public static func exhausted(chinese: Bool) -> String {
        chinese
            ? "连不上这台电脑。请在电脑上打开 Nexting 后点重试。同一 Wi-Fi 会更快。"
            : "Could not reach this computer. Open Nexting on the computer, then retry. Same Wi-Fi is faster."
    }
}
