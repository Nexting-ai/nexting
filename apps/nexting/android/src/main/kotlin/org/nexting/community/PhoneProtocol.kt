package org.nexting.community

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebStorageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.ByteArrayInputStream
import java.net.URI
import org.json.JSONObject

/** A headless runtime for the bundled phone state machine. Never display a web
 * page or load code from the relay. Kotlin owns the complete interface. */
@SuppressLint("SetJavaScriptEnabled")
internal class PhoneProtocol(
    context: Context,
    private val grant: Grant,
    private val script: String,
    private val receive: (String, Any?) -> Unit,
) {
    private val origin = grant.origin
    private val base = "$origin/__community_phone__"
    private val runtime = WebView(context.applicationContext)
    private var closed = false
    private var loaded = false
    private var ready = false
    private var foreground = true
    private var online = true
    private val main = Handler(Looper.getMainLooper())
    private val deadline = Runnable { if (!closed && !ready) receive("unavailable", "timeout") }

    fun start() {
        CookieManager.getInstance().setAcceptCookie(false)
        runtime.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            blockNetworkImage = true
            javaScriptCanOpenWindowsAutomatically = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            cacheMode = WebSettings.LOAD_NO_CACHE
        }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(runtime, "PhoneEvents", setOf(origin)) { view, message, source, mainFrame, _ ->
                if (!closed && loaded && view === runtime && mainFrame && sameOrigin(source) &&
                    message.type == WebMessageCompat.TYPE_STRING) onMessage(message.data)
            }
            openDocument()
        } else {
            receive("unavailable", "messages")
        }
    }

    private fun onMessage(json: String?) {
        val data = runCatching { JSONObject(requireNotNull(json)) }.getOrNull()
        if (data == null) receive("unavailable", "format")
        else if (data.optString("name") == "started") {
            main.removeCallbacks(deadline)
            ready = true
            if (!foreground) send("background")
            if (!online) send("network", false)
        } else receive(data.optString("name"), data.opt("value"))
    }

    private fun openDocument() {
        val socket = "ws" + origin.removePrefix("http")
        val policy = "default-src 'none'; connect-src $origin $socket; base-uri 'none'; form-action 'none'"
        val blank = "<!doctype html><meta charset=utf-8>".toByteArray()
        runtime.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?) = true

            override fun shouldInterceptRequest(view: WebView?, request: WebResourceRequest): WebResourceResponse? {
                // Serve exactly one local document under the confirmed origin.
                // The relay never provides a page, script, redirect or subframe.
                if (request.isForMainFrame && request.method == "GET" && request.url.toString() == base) {
                    return WebResourceResponse("text/html", "UTF-8", 200, "OK",
                        mapOf("Content-Security-Policy" to policy, "Cache-Control" to "no-store"),
                        ByteArrayInputStream(blank))
                }
                if (!request.isForMainFrame && sameOrigin(request.url) &&
                    request.url.encodedPath?.startsWith("/api/v1/") == true &&
                    request.method in setOf("GET", "POST", "DELETE")) return null
                return WebResourceResponse("text/plain", "utf-8", 403, "Denied", emptyMap(), ByteArrayInputStream(byteArrayOf()))
            }

            override fun onPageStarted(view: WebView, url: String?, icon: Bitmap?) {
                if (!closed && (url != base || loaded)) {
                    view.stopLoading()
                    receive("unavailable", "navigation")
                }
            }

            override fun onPageFinished(view: WebView, url: String?) {
                if (closed || url != base || loaded) return
                loaded = true
                // The only script is a build-time asset. The credential is a JSON
                // value, never a URL, HTML, console message or storage key.
                val guard = "location.href === ${JSONObject.quote(base)} && window === window.top && " +
                    "typeof globalThis.PhoneEvents?.postMessage === 'function' && typeof startPhone === 'function'"
                view.evaluateJavascript(script + "\n;" + guard) { ready ->
                    if (closed) return@evaluateJavascript
                    if (ready != "true" || view.url != base) {
                        receive("unavailable", if (ready != "true") "asset" else "location")
                        return@evaluateJavascript
                    }
                    view.evaluateJavascript("if ($guard) void startPhone(JSON.parse(${JSONObject.quote(grant.serialized)}))", null)
                }
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                if (!closed) {
                    closed = true
                    main.removeCallbacks(deadline)
                    view.destroy()
                    receive("unavailable", "renderer")
                }
                return true
            }
        }
        main.postDelayed(deadline, 15_000)
        runtime.loadUrl(base)
    }

    private fun sameOrigin(uri: Uri): Boolean {
        val parsed = runCatching { URI(uri.toString()) }.getOrNull() ?: return false
        return parsed.rawUserInfo == null && parsed.rawAuthority != null &&
            runCatching { relayOrigin(URI("${parsed.scheme}://${parsed.rawAuthority}")) == origin }.getOrDefault(false)
    }

    fun send(name: String, value: Any? = null) {
        if (closed) return
        if (name == "background") foreground = false
        if (name == "foreground") foreground = true
        if (name == "network") online = value != false
        if (!ready) return
        val args = when (value) {
            null -> "null"
            is Boolean, is JSONObject -> value.toString()
            is String -> JSONObject.quote(value)
            else -> error("Unexpected phone command")
        }
        runtime.evaluateJavascript("void sessionAction(${JSONObject.quote(name)},$args)", null)
    }

    fun close() {
        if (closed) return
        closed = true
        main.removeCallbacks(deadline)
        runtime.stopLoading()
        runtime.destroy()
    }

    companion object {
        fun removeData(done: () -> Unit) {
            val storage = WebStorage.getInstance()
            if (WebViewFeature.isFeatureSupported(WebViewFeature.DELETE_BROWSING_DATA)) {
                WebStorageCompat.deleteBrowsingData(storage) { done() }
            } else {
                storage.deleteAllData()
                done()
            }
        }
    }
}
