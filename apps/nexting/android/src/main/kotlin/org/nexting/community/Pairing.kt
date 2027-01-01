package org.nexting.community

import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URI
import java.util.Locale
import org.json.JSONObject

internal val engineNames = linkedMapOf(
    "cc" to "Claude Code", "codex" to "Codex", "cursor" to "Cursor", "grok" to "Grok Build",
    "opencode" to "OpenCode", "kimi" to "Kimi Code", "hermes" to "Hermes", "openclaw" to "OpenClaw",
    "dsh" to "DeepSeek Harness", "pi" to "Pi", "antigravity" to "Antigravity",
)

internal class ExpiredInvitation : Exception()

/** A single origin for HTTPS (or an explicit IPv4 loopback port over USB).
 * Refuse ambiguous spellings that browsers could interpret as another host. */
internal fun relayOrigin(url: URI): String {
    require(url.rawUserInfo == null && url.rawQuery == null && url.rawFragment == null)
    require(url.rawPath == "" || url.rawPath == "/")
    val name = requireNotNull(url.host).lowercase(Locale.ROOT)
    require(url.rawAuthority.equals(name + if (url.port == -1) "" else ":${url.port}", ignoreCase = true))
    require(url.port == -1 || url.port in 1..65535)
    require(name.length in 1..253 && !name.endsWith('.') && !name.contains('%'))
    val usb = name == "127.0.0.1" && url.port > 0 && url.port != 80 && url.scheme == "http"
    require(usb || url.scheme == "https")
    if (!name.startsWith('[') && name != "127.0.0.1") {
        val end = name.substringAfterLast('.')
        if (end.all(Char::isDigit) || end.startsWith("0x")) {
            val parts = name.split('.')
            require(parts.size == 4 && parts.all { it.toIntOrNull() in 0..255 && it.toInt().toString() == it })
        }
    }
    require(!Regex("""(^|\.)(nexting|pinclaw)\.ai$""").containsMatchIn(name))
    val suffix = if (url.port == -1 || url.port == 443 && !usb) "" else ":${url.port}"
    return "${url.scheme}://$name$suffix"
}

internal class Invitation private constructor(val origin: String, private val secret: String) {
    companion object {
        fun parse(input: String): Invitation {
            require(input.length <= 2048)
            val raw = input.trim()
            require(raw.count { it == '#' } == 1)
            val part = raw.substringAfter('#')
            require(Regex("invite=[A-Za-z0-9_-]{43}").matches(part))
            return Invitation(relayOrigin(URI(raw.substringBefore('#'))), part.removePrefix("invite="))
        }
    }

    /** Only redeem after the user has verified the hostname. Never follow redirects. */
    fun redeem(): Grant {
        val connection = URI("$origin/selfhost/invitations/redeem").toURL().openConnection() as HttpURLConnection
        try {
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            connection.connectTimeout = 15_000
            connection.readTimeout = 15_000
            connection.requestMethod = "POST"
            connection.setRequestProperty("Authorization", "Bearer $secret")
            connection.setRequestProperty("Accept", "application/json")
            when (connection.responseCode) {
                410 -> throw ExpiredInvitation()
                200, 201 -> Unit
                else -> error("Invitation not accepted")
            }
            val bytes = ByteArrayOutputStream()
            connection.inputStream.use { stream ->
                val chunk = ByteArray(4096)
                while (true) {
                    val n = stream.read(chunk)
                    if (n < 0) break
                    require(bytes.size() + n <= 65536)
                    bytes.write(chunk, 0, n)
                }
            }
            return Grant.redeemed(origin, JSONObject(bytes.toString("UTF-8")))
        } finally {
            connection.disconnect()
        }
    }
}

internal class Grant private constructor(
    val origin: String,
    val engines: List<String>,
    val scheduler: Boolean,
    val serialized: String,
) {
    companion object {
        fun saved(value: String): Grant {
            val document = JSONObject(value)
            val origin = relayOrigin(URI(document.getString("serverUrl")))
            return parse(origin, document, document.getJSONObject("web"))
        }

        fun redeemed(origin: String, response: JSONObject): Grant = parse(origin, response, response)

        private fun parse(origin: String, document: JSONObject, web: JSONObject): Grant {
            require(document.get("version") == 1 && relayOrigin(URI(document.getString("serverUrl"))) == origin)
            val bridges = web.getJSONObject("bridges")
            val allowed = bridges.keys().asSequence().toList()
            require(allowed.isNotEmpty() && allowed.all { it in engineNames || it == "scheduler" })
            val safe = JSONObject()
            for (engine in allowed) safe.put(engine, bridges.field(engine))
            val limited = JSONObject().put("deviceId", web.field("deviceId"))
                .put("token", web.field("token").also { require(it.length >= 32) })
                .put("bridges", safe)
            val pairing = JSONObject().put("version", 1).put("serverUrl", origin)
                .put("accountScope", document.field("accountScope")).put("web", limited)
            return Grant(origin, allowed.filter { it != "scheduler" }, "scheduler" in allowed, pairing.toString())
        }

        private fun JSONObject.field(name: String) = (get(name) as String).also { value ->
            require(value.isNotBlank() && value.length <= 4096 && value.none(Char::isISOControl))
        }
    }
}
