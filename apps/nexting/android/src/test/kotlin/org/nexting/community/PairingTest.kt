package org.nexting.community

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.net.URI
import java.net.ServerSocket
import java.net.InetAddress
import kotlin.concurrent.thread

class PairingTest {
    private val code = "a".repeat(43)
    private val site = "https://relay.example"
    private fun response(origin: String = site) = JSONObject().put("version", 1).put("accountScope", "example")
        .put("serverUrl", origin).put("deviceId", "phone-a").put("token", "b".repeat(40))
        .put("bridges", JSONObject().put("scheduler", "desktop").put("codex", "desktop-b"))

    @Test fun confirmOnlyExactOrigins() {
        assertEquals(site, Invitation.parse("https://RELAY.example:443/#invite=$code").origin)
        assertEquals("http://127.0.0.1:17431", Invitation.parse("http://127.0.0.1:17431/#invite=$code").origin)
        assertEquals("https://relay.example:9443", relayOrigin(URI("https://relay.example:9443")))
        val invalid = listOf(
            "http://relay.example", "http://localhost:80", "http://192.0.2.1:1111", "http://127.1:5555",
            "http://127.0.0.1", "https://user@relay.example", "$site/x", "$site?", "$site.", "$site:0", "$site:65536",
            "https://0x7f000001", "https://127.000.000.1", "https://relay.example:0443", "https://a.example@b.example",
            "https://" + listOf("sub","nexting","ai").joinToString("."), "https://" + listOf("pinclaw","ai").joinToString("."),
            "file:///tmp", "javascript:alert(1)", "https://relay.example/#", "$site/%2e%2e/"
        )
        for (address in invalid) assertThrows(address, Exception::class.java) {
            Invitation.parse("$address#invite=$code")
        }
        for (tail in listOf("", "#invite=a", "#invite=$code&more", "#INVITE=$code", "?invite=$code", "#invite=$code#")) {
            assertThrows(Exception::class.java) { Invitation.parse(site + tail) }
        }
    }

    @Test fun persistOnlyADeviceGrant() {
        val grant = Grant.redeemed(site, response().put("adminToken", "must-not-save").put("extra", 42))
        assertEquals(listOf("codex"), grant.engines)
        assertTrue(grant.scheduler)
        assertFalse(grant.serialized.contains("admin"))
        assertFalse(grant.serialized.contains("extra"))
        assertEquals(grant.serialized, Grant.saved(grant.serialized).serialized)
        val tasks = Grant.redeemed(site, response().put("bridges", JSONObject().put("scheduler", "desktop")))
        assertTrue(tasks.scheduler && tasks.engines.isEmpty())
    }

    @Test fun rejectUnknownAndCrossOriginGrants() {
        for (bad in listOf(response("https://other.example"), response("$site:1443"), response().put("version", "1"),
            response().put("accountScope",""), response().put("token", "short"), response().put("deviceId", 1),
            response().put("bridges", JSONObject()), response().put("bridges", JSONObject().put("scheduler", 18)),
            response().put("bridges", JSONObject().put("scheduler","test").put("extra","test")))) {
            assertThrows(Exception::class.java) { Grant.redeemed(site, bad) }
        }
    }

    @Test fun consumeOnlyPostBearerAndSurfaceExpiredCodesWithoutFollowingRedirects() {
        for (status in listOf(201,410,307)) {
            ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { server ->
                val origin = "http://127.0.0.1:${server.localPort}"
                val invitation = Invitation.parse("$origin/#invite=$code")
                val headers = mutableListOf<String>()
                val fixture = thread {
                    server.accept().use { client ->
                        client.soTimeout = 5000
                        val reader = client.getInputStream().bufferedReader()
                        while (true) {
                            val line = reader.readLine() ?: break
                            if (line.isBlank()) break
                            headers.add(line)
                        }
                        val body = response(origin).toString()
                        val payload = "HTTP/1.1 $status Test\r\nLocation: $origin/fail\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n$body"
                        client.getOutputStream().write(payload.toByteArray())
                    }
                }
                when (status) {
                    201 -> assertEquals(origin, invitation.redeem().origin)
                    410 -> assertThrows(ExpiredInvitation::class.java) { invitation.redeem() }
                    307 -> assertThrows(IllegalStateException::class.java) { invitation.redeem() }
                }
                fixture.join(5000)
                assertEquals("POST /selfhost/invitations/redeem HTTP/1.1", headers.first())
                assertTrue(headers.any { it.equals("Authorization: Bearer $code", ignoreCase = true) })
                assertFalse(headers.first().contains(code))
            }
        }
    }
}
