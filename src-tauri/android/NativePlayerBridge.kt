package com.hghubx.media

import android.graphics.Color
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.Gravity
import android.view.TextureView
import android.view.View
import android.webkit.WebView
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.TextView
import androidx.annotation.Keep
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.LifecycleOwner
import androidx.media3.common.C
import androidx.media3.common.ColorInfo
import androidx.media3.common.Format
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.TrackGroup
import androidx.media3.common.TrackSelectionOverride
import androidx.media3.common.Tracks
import androidx.media3.common.VideoSize
import androidx.media3.common.text.Cue
import androidx.media3.common.text.CueGroup
import androidx.media3.common.util.Log
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlaybackException
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.analytics.AnalyticsListener
import androidx.media3.exoplayer.drm.DrmSessionManager
import androidx.media3.exoplayer.hls.HlsMediaSource
import androidx.media3.exoplayer.mediacodec.MediaCodecInfo
import androidx.media3.exoplayer.mediacodec.MediaCodecSelector
import androidx.media3.exoplayer.mediacodec.MediaCodecUtil
import androidx.media3.exoplayer.source.MediaSource
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.extractor.DefaultExtractorsFactory
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import kotlin.math.roundToInt
import kotlin.math.roundToLong
import org.json.JSONArray
import org.json.JSONObject

// Both editions use this exact JNI name. Never install a JavascriptInterface
// for native playback: the Rust lease owner is the only caller.
@Keep
@androidx.annotation.OptIn(UnstableApi::class)
object NativePlayerBridge {
  private val main = Handler(Looper.getMainLooper())
  @Volatile private var host: Host? = null

  private external fun register()

  fun bind(owner: LifecycleOwner, web: WebView, background: () -> Boolean = { false }) {
    if (owner.lifecycle.currentState == Lifecycle.State.DESTROYED) return
    try { register() } catch (_: UnsatisfiedLinkError) { return }
    host?.destroy()
    val next = Host(owner.lifecycle, web, background)
    host = next
    owner.lifecycle.addObserver(next)
  }

  fun backgroundChanged(owner: LifecycleOwner) {
    host?.takeIf { it.lifecycle === owner.lifecycle }?.pauseIfHidden()
  }

  // Rust SERIAL orders calls; capture the binding before posting so queued
  // work cannot cross an Activity recreation. A timed-out close still drains.
  fun request(
    session: String, action: String, url: String,
    x: Double, y: Double, w: Double, h: Double,
  ): String? {
    val bound = host ?: return null
    if (Looper.myLooper() == Looper.getMainLooper()) return null
    val task = FutureTask<String?> {
      if (host !== bound) null else bound.execute(session, action, url, x, y, w, h)
    }
    if (!main.post(task)) return null
    return try {
      task.get(5, TimeUnit.SECONDS)
    } catch (_: Exception) {
      if (action != "close") task.cancel(false)
      null
    }
  }

  private class Host(
    val lifecycle: Lifecycle,
    val web: WebView,
    val background: () -> Boolean,
  ) : LifecycleEventObserver {
    private var active: Playback? = null

    override fun onStateChanged(source: LifecycleOwner, event: Lifecycle.Event) {
      when (event) {
        Lifecycle.Event.ON_STOP -> pauseIfHidden()
        Lifecycle.Event.ON_DESTROY -> destroy()
        else -> Unit
      }
    }

    private fun allowed() = lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED) || background()

    fun pauseIfHidden() {
      if (!allowed()) active?.player?.pause()
    }

    fun destroy() {
      if (host === this) host = null
      lifecycle.removeObserver(this)
      close()
    }

    private fun close() {
      val old = active ?: return
      active = null
      old.release()
    }

    fun execute(
      session: String, action: String, url: String,
      x: Double, y: Double, w: Double, h: Double,
    ): String? {
      if (action == "open") {
        if (!allowed() || !web.isAttachedToWindow || !web.isHardwareAccelerated) return null
        val parent = web.parent as? FrameLayout ?: return null
        val segment = NativeSegment(session, url)
        val mode = x.toInt().coerceIn(0, 2)
        close()
        val next = Playback(session, web, parent, segment, lifecycle, mode)
        active = next
        try {
          next.prepare()
          return next.status()
        } catch (_: Throwable) {
          close()
          return null
        }
      }
      val current = active?.takeIf { it.session == session }
      if (action == "close") {
        if (current != null) close()
        return "null"
      }
      current ?: return null
      val player = current.player
      when (action) {
        "layout" -> {
          current.layout(doubleArrayOf(x, y, w, h))
          return "null"
        }
        "tracks" -> return current.tracks()
        "stats" -> return current.stats()
        "hwdec" -> {
          current.setDecoderMode(x.toInt().coerceIn(0, 2))
          return current.stats()
        }
        "audio", "subtitle" -> {
          val id = x.toInt()
          if (x != id.toDouble() || !current.select(action == "subtitle", id)) return null
        }
        "fit" -> current.fit(x.toInt())
        "play" -> {
          if (current.failed) return null
          if (allowed()) {
            if (player.playbackState == Player.STATE_ENDED && !current.isLive()) player.seekTo(0L)
            player.play()
          }
        }
        "pause" -> player.pause()
        "seek" -> if (!current.isLive()) player.seekTo((x * 1000).roundToLong())
        "volume" -> player.volume = x.toFloat()
        "rate" -> player.setPlaybackSpeed(x.toFloat())
        "status" -> Unit
        else -> return null
      }
      return current.status()
    }
  }
}

@androidx.annotation.OptIn(UnstableApi::class)
private class Playback(
  val session: String,
  private val web: WebView,
  private val parent: FrameLayout,
  private var segment: NativeSegment,
  private val lifecycle: Lifecycle,
  private var decoderMode: Int, // 0 = auto, 1 = hw-copy (compat), 2 = sw
) {
  private val layer = FrameLayout(web.context).apply {
    setBackgroundColor(Color.BLACK)
    importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
    descendantFocusability = FrameLayout.FOCUS_BLOCK_DESCENDANTS
    isClickable = false
    isFocusable = false
  }
  private val texture = TextureView(web.context).apply {
    isClickable = false
    isFocusable = false
  }
  // No media3-ui dependency. This overlay only receives decoded in-band cues.
  private val captions = FrameLayout(web.context).apply {
    isClickable = false
    isFocusable = false
    descendantFocusability = FrameLayout.FOCUS_BLOCK_DESCENDANTS
  }
  private data class Choice(val group: TrackGroup, val index: Int)
  private val ids = mutableMapOf<Choice, Int>()
  private var cues: List<Cue> = emptyList()
  private var rect: DoubleArray? = null
  private var size = VideoSize.UNKNOWN
  private var rendered = false
  private var released = false
  var failed = false
    private set
  private val resized = View.OnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> resize() }

  private var retried = false
  private var videoTracks = Tracks.EMPTY
  private var waitingSince = 0L
  private var listener: Player.Listener? = null
  private var analytics: AnalyticsListener? = null
  private var activeDecoderName: String = ""
  private var activeDecoderHw: Boolean? = null
  private var droppedFramesTotal: Long = 0L
  lateinit var player: ExoPlayer
    private set

  fun isLive(): Boolean = segment.kind == "flv" || (::player.isInitialized && player.isCurrentMediaItemLive)

  private fun decoderModeName(): String = when (decoderMode) {
    1 -> "hw-copy"
    2 -> "sw"
    else -> "auto"
  }

  private fun classifyHardware(decoderName: String, mime: String?): Boolean {
    if (mime != null) {
      val info = runCatching {
        MediaCodecSelector.DEFAULT.getDecoderInfos(mime, false, false)
          .firstOrNull { it.name.equals(decoderName, ignoreCase = true) }
      }.getOrNull()
      if (info != null) return info.hardwareAccelerated
    }
    val lower = decoderName.lowercase()
    return !lower.startsWith("c2.android.") &&
      !lower.startsWith("omx.google.") &&
      !lower.contains(".sw.") &&
      !lower.contains("software")
  }

  private fun buildPlayer(mode: Int): ExoPlayer {
    Log.setLogLevel(Log.LOG_LEVEL_OFF)
    val softwareOnly = mode == 2
    val compatHw = mode == 1
    val renderers = DefaultRenderersFactory(web.context)
      .setMediaCodecSelector(MediaCodecSelector { mime, secure, tunneling ->
        val codecs = MediaCodecSelector.DEFAULT.getDecoderInfos(mime, secure, tunneling)
        when {
          !mime.startsWith("video/") -> codecs
          softwareOnly -> codecs.filter { it.softwareOnly }
          compatHw -> codecs.sortedWith(
            compareByDescending<MediaCodecInfo> { it.hardwareAccelerated }
              .thenBy { it.tunneling }
              .thenByDescending { it.vendor }
          )
          else -> codecs.sortedByDescending { it.hardwareAccelerated }
        }
      })
      .setEnableDecoderFallback(true)
    val loadControl = DefaultLoadControl.Builder()
      .setBufferDurationsMs(15_000, 60_000, 1_500, 3_000)
      .build()
    return ExoPlayer.Builder(web.context, renderers)
      .setLoadControl(loadControl)
      .setLooper(Looper.getMainLooper())
      .setUsePlatformDiagnostics(false)
      .setHandleAudioBecomingNoisy(true)
      .build()
  }

  private fun buildMediaSource(): MediaSource {
    val item = MediaItem.fromUri(segment.mediaUri)
    return when (segment.kind) {
      "hls" -> HlsMediaSource.Factory(segment)
        .setDrmSessionManagerProvider { DrmSessionManager.DRM_UNSUPPORTED }
        .setAllowChunklessPreparation(true)
        .setLoadErrorHandlingPolicy(DefaultLoadErrorHandlingPolicy(2))
        .createMediaSource(item)
      "flv" -> ProgressiveMediaSource.Factory(segment, DefaultExtractorsFactory())
        .setDrmSessionManagerProvider { DrmSessionManager.DRM_UNSUPPORTED }
        .setLoadErrorHandlingPolicy(DefaultLoadErrorHandlingPolicy(0))
        .createMediaSource(item)
      else -> ProgressiveMediaSource.Factory(segment, DefaultExtractorsFactory())
        .setDrmSessionManagerProvider { DrmSessionManager.DRM_UNSUPPORTED }
        .setLoadErrorHandlingPolicy(DefaultLoadErrorHandlingPolicy(2))
        .createMediaSource(item)
    }
  }

  fun prepare() {
    player = buildPlayer(decoderMode)
    // Keep the texture attached even before the first layout: paused playback
    // needs a real surface for onRenderedFirstFrame. WebView stays on top.
    layer.addView(texture, FrameLayout.LayoutParams(1, 1, Gravity.CENTER))
    layer.addView(captions, FrameLayout.LayoutParams(
      FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
    player.trackSelectionParameters = player.trackSelectionParameters.buildUpon()
      .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
      .build()
    parent.addView(layer, parent.indexOfChild(web), FrameLayout.LayoutParams(1, 1))
    web.addOnLayoutChangeListener(resized)
    start(C.TIME_UNSET, false)
  }

  fun setDecoderMode(nextMode: Int) {
    if (released || failed || nextMode == decoderMode) return
    decoderMode = nextMode
    retried = nextMode == 2
    rebuildAtCurrent(nextMode)
  }

  private fun rebuildAtCurrent(mode: Int): Boolean {
    val live = isLive()
    val position = if (live) C.TIME_UNSET else player.currentPosition.coerceAtLeast(0L)
    val play = player.playWhenReady
    val volume = player.volume
    val params = player.playbackParameters
    val selections = player.trackSelectionParameters
    return try {
      val next = segment.newAttempt()
      val replacement = buildPlayer(mode)
      disposePlayer()
      segment = next
      player = replacement
      rendered = false
      waitingSince = 0L
      videoTracks = Tracks.EMPTY
      activeDecoderName = ""
      activeDecoderHw = null
      droppedFramesTotal = 0L
      player.volume = volume
      player.playbackParameters = params
      player.trackSelectionParameters = selections
      start(position, play)
      true
    } catch (_: Exception) {
      false
    }
  }

  private fun start(position: Long, play: Boolean) {
    val source = buildMediaSource()
    val owner = player
    val events = object : Player.Listener {
      private fun active() = !released && !failed && player === owner

      override fun onTracksChanged(tracks: Tracks) {
        if (!active()) return
        if (tracks.containsType(C.TRACK_TYPE_VIDEO)) videoTracks = tracks
        if (!tracks.isTypeSelected(C.TRACK_TYPE_TEXT)) showCues(emptyList())
      }

      override fun onPlaybackStateChanged(playbackState: Int) {
        if (active()) waitingSince = 0L
      }

      override fun onCues(cueGroup: CueGroup) {
        if (!active()) return
        if (C.TRACK_TYPE_TEXT in owner.trackSelectionParameters.disabledTrackTypes ||
            !owner.currentTracks.isTypeSelected(C.TRACK_TYPE_TEXT)) {
          showCues(emptyList())
        } else {
          showCues(cueGroup.cues)
        }
      }

      override fun onRenderedFirstFrame() {
        if (active()) rendered = true
      }

      override fun onVideoSizeChanged(videoSize: VideoSize) {
        if (!active() || videoSize.width <= 0 || videoSize.height <= 0) return
        size = videoSize
        resize()
      }
    }
    val metrics = object : AnalyticsListener {
      private fun active() = !released && !failed && player === owner

      override fun onVideoDecoderInitialized(
        eventTime: AnalyticsListener.EventTime,
        decoderName: String,
        initializedTimestampMs: Long,
        initializationDurationMs: Long,
      ) {
        if (!active()) return
        activeDecoderName = decoderName
        activeDecoderHw = classifyHardware(decoderName, owner.videoFormat?.sampleMimeType)
      }

      override fun onDroppedVideoFrames(
        eventTime: AnalyticsListener.EventTime,
        droppedFrames: Int,
        elapsedMs: Long,
      ) {
        if (!active() || droppedFrames <= 0) return
        droppedFramesTotal += droppedFrames.toLong()
      }
    }
    listener = events
    analytics = metrics
    player.addListener(events)
    player.addAnalyticsListener(metrics)
    player.setVideoTextureView(texture)
    if (position != C.TIME_UNSET && position > 0L) {
      player.setMediaSource(source, position)
    } else {
      player.setMediaSource(source)
    }
    player.playWhenReady = play
    player.prepare()
  }

  private fun hasSoftware(format: Format): Boolean {
    if (format.sampleMimeType?.startsWith("video/") != true || format.drmInitData != null) return false
    return runCatching {
      MediaCodecUtil.getDecoderInfosSoftMatch(MediaCodecSelector.DEFAULT, format, false, false)
        .any { it.softwareOnly && it.isFormatSupported(format) }
    }.getOrDefault(false)
  }

  private fun canRetry(error: PlaybackException?): Boolean {
    if (retried || decoderMode == 2) return false
    if (error != null) {
      val renderer = error as? ExoPlaybackException ?: return false
      if (renderer.type != ExoPlaybackException.TYPE_RENDERER) return false
      return renderer.rendererFormat?.let { hasSoftware(it) } == true
    }
    val selected = videoTracks.isTypeSelected(C.TRACK_TYPE_VIDEO)
    return videoTracks.groups.any { group ->
      group.type == C.TRACK_TYPE_VIDEO && (0 until group.length).any { index ->
        (!selected || group.isTrackSelected(index)) && hasSoftware(group.getTrackFormat(index))
      }
    }
  }

  // The controller polls even while paused and waits for a real first frame
  // before sending play. Rebuild outside listener dispatch, on the main thread.
  private fun checkVideo() {
    if (released || failed) return
    val error = player.playerError
    val state = player.playbackState
    if (error == null) {
      val ready = state == Player.STATE_READY
      val missing = ready && !player.currentTracks.isTypeSelected(C.TRACK_TYPE_VIDEO)
      if (!missing && !(state == Player.STATE_ENDED && !rendered)) {
        if (!ready || rendered || !texture.isAvailable || !texture.isShown ||
            !lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) {
          waitingSince = 0L
          return
        }
        val now = SystemClock.elapsedRealtime()
        if (waitingSince == 0L) waitingSince = now
        if (now - waitingSince < 4000L) return
      }
    }
    if (canRetry(error)) {
      retried = true
      if (rebuildAtCurrent(2)) return
    }
    failed = true
    showCues(emptyList())
    player.pause()
    segment.cancel()
  }

  // IDs belong to the lease, not to the current ordering of the renderers.
  // Equal TrackGroups from a re-extraction also match Media3's saved overrides.
  private fun choices(type: Int): List<Choice> = player.currentTracks.groups
    .filter { it.type == type }
    .flatMap { group ->
      (0 until group.length).filter { group.isTrackSupported(it) }
        .map { Choice(group.mediaTrackGroup, it) }
    }

  fun tracks(): String {
    fun list(type: Int): JSONArray {
      val result = JSONArray()
      for (choice in choices(type)) {
        val format = choice.group.getFormat(choice.index)
        val selected = player.currentTracks.groups.any {
          it.mediaTrackGroup == choice.group && it.isTrackSelected(choice.index)
        }
        result.put(JSONObject()
          .put("id", ids.getOrPut(choice) { ids.size })
          .put("title", format.label.orEmpty())
          .put("language", format.language.orEmpty())
          .put("selected", selected && type !in player.trackSelectionParameters.disabledTrackTypes))
      }
      return result
    }
    return JSONObject()
      .put("audio", list(C.TRACK_TYPE_AUDIO))
      .put("subtitles", list(C.TRACK_TYPE_TEXT))
      .put("chapters", JSONArray())
      .toString()
  }

  fun select(subtitle: Boolean, id: Int): Boolean {
    if (failed || released) return false
    val type = if (subtitle) C.TRACK_TYPE_TEXT else C.TRACK_TYPE_AUDIO
    val off = subtitle && id == -1
    val builder = player.trackSelectionParameters.buildUpon()
      .clearOverridesOfType(type)
      .setTrackTypeDisabled(type, off)
    if (!off) {
      val choice = choices(type).firstOrNull { ids[it] == id } ?: return false
      builder.setOverrideForType(TrackSelectionOverride(choice.group, choice.index))
    }
    val selection = builder.build()
    if (selection == player.trackSelectionParameters) return true
    if (subtitle) showCues(emptyList())
    player.trackSelectionParameters = selection
    return true
  }

  private fun showCues(next: List<Cue>) {
    cues = next
    captions.removeAllViews()
    val bounds = layer.layoutParams ?: return
    val w = bounds.width
    val h = bounds.height
    if (next.isEmpty() || w <= 1 || h <= 1) return
    val lines = mutableListOf<String>()
    for (cue in next) {
      // Literal text only: no HTML, links, spans or URI-based images.
      cue.text?.toString()?.takeIf { it.isNotBlank() }?.let { lines.add(it) }
      val bitmap = cue.bitmap ?: continue
      val bw = (w * (if (cue.size in 0f..1f) cue.size else 1f)).roundToInt().coerceAtLeast(1)
      val bh = (if (cue.bitmapHeight in 0f..1f) h * cue.bitmapHeight
        else bw.toFloat() * bitmap.height / bitmap.width).roundToInt().coerceIn(1, h)
      fun offset(fraction: Float, anchor: Int, span: Int, extent: Int, fallback: Int): Int {
        if (fraction !in 0f..1f) return fallback
        val shift = when (anchor) {
          Cue.ANCHOR_TYPE_END -> extent
          Cue.ANCHOR_TYPE_MIDDLE -> extent / 2
          else -> 0
        }
        return ((span * fraction).roundToInt() - shift).coerceIn(0, span - extent)
      }
      val image = ImageView(web.context).apply { setImageBitmap(bitmap) }
      captions.addView(image, FrameLayout.LayoutParams(bw, bh, Gravity.LEFT or Gravity.TOP).apply {
        leftMargin = offset(cue.position, cue.positionAnchor, w, bw, (w - bw) / 2)
        topMargin = offset(cue.line, cue.lineAnchor, h, bh, h - bh)
      })
    }
    if (lines.isNotEmpty()) {
      val label = TextView(web.context).apply {
        text = lines.joinToString("\n")
        gravity = Gravity.CENTER
        setTextColor(Color.WHITE)
        setTextSize(android.util.TypedValue.COMPLEX_UNIT_PX, minOf(h * .055f, w * .045f))
        setShadowLayer(4f, 1f, 1f, Color.BLACK)
        setBackgroundColor(0x80000000.toInt())
        maxWidth = (w * .94f).roundToInt()
      }
      captions.addView(label, FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT,
        Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL).apply { bottomMargin = h / 14 })
    }
  }

  private fun shortCodec(format: Format?): String {
    val mime = format?.sampleMimeType ?: return ""
    return when (mime) {
      "video/hevc" -> "hevc"
      "video/avc" -> "h264"
      "video/av01" -> "av1"
      "video/x-vnd.on2.vp9" -> "vp9"
      "audio/mp4a-latm" -> "aac"
      "audio/eac3" -> "eac3"
      "audio/ac3" -> "ac3"
      "audio/opus" -> "opus"
      "audio/flac" -> "flac"
      else -> mime.substringAfter('/', mime)
    }
  }

  private fun formatColorSpace(info: ColorInfo?): String {
    if (info == null) return ""
    val space = when (info.colorSpace) {
      C.COLOR_SPACE_BT2020 -> "bt.2020"
      C.COLOR_SPACE_BT709 -> "bt.709"
      C.COLOR_SPACE_BT601 -> "bt.601"
      else -> ""
    }
    val transfer = when (info.colorTransfer) {
      C.COLOR_TRANSFER_ST2084 -> "pq"
      C.COLOR_TRANSFER_HLG -> "hlg"
      C.COLOR_TRANSFER_SDR -> "sdr"
      else -> ""
    }
    return listOf(space, transfer).filter { it.isNotEmpty() }.joinToString(" / ")
  }

  fun stats(): String {
    val vf = player.videoFormat
    val af = player.audioFormat
    val pos = player.currentPosition.coerceAtLeast(0L)
    val buffered = (player.bufferedPosition - pos).coerceAtLeast(0L) / 1000.0
    val fps = vf?.frameRate?.takeIf { it > 0f && it.isFinite() }?.toDouble() ?: 0.0
    val protocol = when (segment.kind) {
      "hls" -> "hls"
      "flv" -> "flv"
      else -> "direct"
    }
    return JSONObject()
      .put("engine", "media3")
      .put("decoderMode", decoderModeName())
      .put("hardware", activeDecoderHw ?: JSONObject.NULL)
      .put("decoder", activeDecoderName)
      .put("videoCodec", shortCodec(vf))
      .put("audioCodec", shortCodec(af))
      .put("width", size.width)
      .put("height", size.height)
      .put("fps", (fps * 10.0).roundToInt() / 10.0)
      .put("droppedFrames", droppedFramesTotal)
      .put("bufferedSecs", (buffered * 10.0).roundToInt() / 10.0)
      .put("colorSpace", formatColorSpace(vf?.colorInfo))
      .put("protocol", protocol)
      .toString()
  }

  fun status(): String {
    checkVideo()
    val ended = player.playbackState == Player.STATE_ENDED
    val live = isLive()
    return JSONObject()
      .put("time", player.currentPosition.coerceAtLeast(0L) / 1000.0)
      .put("duration", if (live) 0.0 else player.duration.coerceAtLeast(0L) / 1000.0)
      .put("paused", !player.playWhenReady || ended || failed)
      .put("ended", ended)
      .put("ready", rendered && !failed)
      .put("error", failed)
      .put("width", size.width)
      .put("height", size.height)
      .put("live", live)
      .toString()
  }

  fun layout(bounds: DoubleArray) {
    if (rect?.contentEquals(bounds) == true) return
    if (rect == null) web.setBackgroundColor(Color.TRANSPARENT)
    rect = bounds
    resize()
  }

  private var fitMode = 0

  fun fit(value: Int) {
    fitMode = value
    resize()
  }

  private fun resize() {
    val (x, y, w, h) = rect ?: return
    if (released) return
    val left = (x * web.width).roundToInt()
    val top = (y * web.height).roundToInt()
    val width = ((x + w).coerceAtMost(1.0) * web.width).roundToInt() - left
    val height = ((y + h).coerceAtMost(1.0) * web.height).roundToInt() - top
    // Never collapse the surface during transient zero-sized WebView layouts.
    if (width <= 0 || height <= 0) {
      layer.alpha = 0f
      return
    }
    layer.alpha = 1f
    val l = web.left - parent.paddingLeft + left
    val t = web.top - parent.paddingTop + top
    val old = layer.layoutParams as FrameLayout.LayoutParams
    if (old.width != width || old.height != height || old.leftMargin != l || old.topMargin != t ||
        old.gravity != (Gravity.LEFT or Gravity.TOP)) {
      layer.layoutParams = FrameLayout.LayoutParams(width, height, Gravity.LEFT or Gravity.TOP).apply {
        leftMargin = l
        topMargin = t
      }
      if (cues.isNotEmpty()) showCues(cues)
    }
    val ratio = size.width.toDouble() * size.pixelWidthHeightRatio / size.height
    val fit = ratio.isFinite() && ratio > 0 && fitMode != 2
    fun extent(view: Int, natural: Int) = if (fitMode == 1) maxOf(view, natural) else minOf(view, natural)
    val tw = if (fit) extent(width, (height * ratio).roundToInt()) else width
    val th = if (fit) extent(height, (width / ratio).roundToInt()) else height
    val surface = texture.layoutParams
    if (surface.width != tw.coerceAtLeast(1) || surface.height != th.coerceAtLeast(1)) {
      texture.layoutParams = FrameLayout.LayoutParams(tw.coerceAtLeast(1), th.coerceAtLeast(1), Gravity.CENTER)
    }
  }

  private fun disposePlayer() {
    showCues(emptyList())
    segment.cancel()
    if (!::player.isInitialized) return
    listener?.let { runCatching { player.removeListener(it) } }
    listener = null
    analytics?.let { runCatching { player.removeAnalyticsListener(it) } }
    analytics = null
    runCatching { player.clearVideoTextureView(texture) }
    runCatching { player.release() }
  }

  fun release() {
    if (released) return
    released = true
    web.removeOnLayoutChangeListener(resized)
    disposePlayer()
    parent.removeView(layer)
    // Both editions inherit tauri.conf.json's opaque window/WebView color.
    if (rect != null) web.setBackgroundColor(0xff071218.toInt())
  }
}
