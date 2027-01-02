package org.nexting.shared

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlin.math.abs
import kotlin.math.roundToInt

object CodexDraftDestination {
    const val BRIDGE = "desktop_app"
    const val TERMINAL = "managed_pty"
    const val CREATE_PATH = "/api/v1/codex/create-turn/explicit-host"
    fun valid(value: String?) = value == BRIDGE || value == TERMINAL
    fun hint(host: String?, zh: Boolean) = when (host) {
        BRIDGE -> if (zh) "回到电脑后，可以在 Codex App 里接着聊。" else "Continue in the Codex app on your computer."
        TERMINAL -> if (zh) "终端运行时，手机可回复，电脑端 Codex 只读。" else "While the terminal is open, reply on your phone. The Codex app is read-only."
        else -> if (zh) "选好托管位置，发送第一条消息即可创建会话。" else "Choose a host, then send the first message to create the session."
    }
}

private fun DrawScope.stars(span: Float, faint: Boolean) {
    val count = (span / 7.dp.toPx()).toInt().coerceAtLeast(1)
    for (i in 0 until count) {
        val x = (i + .5f) * span / count
        if (faint && minOf(x, span - x) > span * .14f) continue
        val point = Offset(x, size.height * (.12f + .76f * ((i * 41 + i * i * 3) % 71) / 71))
        val color = if (faint) Color(0x397469EF) else Color.White.copy(alpha = .45f + (i % 5) / 10f)
        drawCircle(color, (.55f + (i * 7 % 5) / 6f).dp.toPx(), point)
        if (i % 9 == 1) {
            val r = 2.6.dp.toPx()
            drawLine(color, point - Offset(r, 0f), point + Offset(r, 0f), .8.dp.toPx())
            drawLine(color, point - Offset(0f, r), point + Offset(0f, r), .8.dp.toPx())
        }
    }
}

@Composable
fun CodexHostPicker(
    selection: String?, zh: Boolean, terminalAvailable: Boolean = true,
    enabled: Boolean = true, select: (String) -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val night = colors.surface.luminance() < .5f
    val accent = if (night) Color(0xFFB7B1FF) else Color(0xFF5046C8)
    val callback by rememberUpdatedState(select)
    val chosen = CodexDraftDestination.valid(selection)
    Box(Modifier.fillMaxWidth().background(colors.onSurface.copy(alpha = if (night) .12f else .05f),
        RoundedCornerShape(18.dp)).padding(3.dp).selectableGroup()
        .pointerInput(enabled, terminalAvailable) {
            if (!enabled) return@pointerInput
            var dx = 0f
            detectHorizontalDragGestures(onDragStart = { dx = 0f }, onDragEnd = {
                if (abs(dx) > 16.dp.toPx()) {
                    if (dx < 0) callback(CodexDraftDestination.BRIDGE)
                    else if (terminalAvailable) callback(CodexDraftDestination.TERMINAL)
                }
            }) { _, amount -> dx += amount }
        }) {
        if (chosen) {
            val fraction by animateFloatAsState(if (selection == CodexDraftDestination.BRIDGE) 0f else 1f, label = "host")
            BoxWithConstraints(Modifier.matchParentSize()) {
                val shape = RoundedCornerShape(15.dp)
                Canvas(Modifier.offset(x = maxWidth * fraction / 2).fillMaxWidth(.5f).fillMaxHeight().clip(shape)
                    .background(if (night) colors.surface else Color.White)
                    .background(Brush.horizontalGradient(listOf(Color(0x0D266BFF), Color.Transparent, Color(0x0E9356F6))))
                    .border(1.dp, accent.copy(alpha = .3f), shape)) { stars(size.width, true) }
            }
        } else {
            Spacer(Modifier.align(Alignment.Center).size(1.dp, 30.dp).background(colors.onSurface.copy(alpha = .14f)))
        }
        Row(Modifier.fillMaxWidth().heightIn(min = 59.dp).height(IntrinsicSize.Min)) {
            for (id in listOf(CodexDraftDestination.BRIDGE, CodexDraftDestination.TERMINAL)) {
                val bridge = id == CodexDraftDestination.BRIDGE
                val title = if (bridge) { if (zh) "Codex 桥接" else "Codex bridge" }
                    else if (zh) "Nexting 终端" else "Nexting terminal"
                val available = bridge || terminalAvailable
                val detail = when {
                    !available -> if (zh) "此连接不支持" else "Not supported"
                    !terminalAvailable -> if (zh) "连接电脑上的 Codex" else "Use local Codex"
                    bridge -> if (zh) "官方 App 可回复" else "Reply in Codex"
                    else -> if (zh) "官方 App 只读" else "Codex is read-only"
                }
                Column(Modifier.weight(1f).fillMaxHeight().heightIn(min = 59.dp).testTag("codex.host.$id")
                    .clip(RoundedCornerShape(15.dp))
                    .selectable(selected = selection == id, enabled = enabled && available, role = Role.RadioButton) { select(id) }
                    .padding(horizontal = 4.dp, vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp, Alignment.CenterVertically),
                    horizontalAlignment = Alignment.CenterHorizontally) {
                    Text(title, fontSize = 15.sp, lineHeight = 20.sp, textAlign = TextAlign.Center,
                        fontWeight = if (selection == id) FontWeight.SemiBold else FontWeight.Medium,
                        color = when { selection == id -> accent; !available -> colors.onSurfaceVariant; else -> colors.onSurface })
                    Text(detail, fontSize = 12.sp, lineHeight = 16.sp, textAlign = TextAlign.Center, color = colors.onSurfaceVariant)
                }
            }
        }
    }
}

@Composable
fun CodexEffortTrack(levels: List<String>, value: String, valueLabel: String, modifier: Modifier, select: (String) -> Unit) {
    val index = levels.indexOf(value)
    if (index < 0 || levels.size < 2) return
    val fraction by animateFloatAsState(index.toFloat() / levels.lastIndex, label = "effort")
    val trackColor = MaterialTheme.colorScheme.onSurface.copy(alpha = .09f)
    Box(modifier.height(48.dp), contentAlignment = Alignment.Center) {
        Box(Modifier.fillMaxWidth().height(25.dp).clip(RoundedCornerShape(50)).background(trackColor)) {
            Canvas(Modifier.matchParentSize()) {
                val r = 15.dp.toPx()
                val span = r + (size.width - 2 * r).coerceAtLeast(0f) * fraction
                drawRect(Brush.horizontalGradient(listOf(Color(0xFF0A50D9), Color(0xFF646BFD),
                    Color(0xFFB087FF), Color(0xFF764BEC)), endX = span), size = Size(span, size.height))
                stars(span, false)
            }
        }
        Canvas(Modifier.matchParentSize()) {
            val r = 15.dp.toPx()
            val center = Offset(r + (size.width - 2 * r).coerceAtLeast(0f) * fraction, size.height / 2)
            drawCircle(Color(0x18000000), r + 1.dp.toPx(), center + Offset(0f, 1.dp.toPx()))
            drawCircle(Color.White, r, center)
        }
        // Keep Material's keyboard, gesture and accessibility behaviour.
        Slider(index.toFloat(), { pos ->
            val next = levels[pos.roundToInt().coerceIn(levels.indices)]
            if (next != value) select(next)
        }, Modifier.fillMaxWidth().alpha(0f).testTag("codex.effort").semantics { stateDescription = valueLabel },
            valueRange = 0f..levels.lastIndex.toFloat(), steps = levels.size - 2)
    }
}
