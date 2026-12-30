package com.hghubx.media

import android.net.Uri
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import java.io.BufferedInputStream
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.Socket

// Private wire contract with ios_media_http.rs. No Android-wide cleartext
// exception, URL handlers, ambient cookies, proxy selection or redirect handling.
// Media3 only ever sees opaque 127.0.0.1 capability URIs bound to the active session.
@UnstableApi
internal class NativeSegment(private val session: String, private val source: String) : DataSource.Factory {
  companion object {
    private val rootRoute =
      Regex("""http://127\.0\.0\.1:([1-9][0-9]{0,4})/([0-9a-f]{64})/(seg|hls|flv)\?native=([0-9a-f]{32})""")
    private val childToken = Regex("""^[0-9]{1,18}$""")
  }

  val port: Int
  val cap: String
  val kind: String // "seg" | "hls" | "flv"
  val mediaUri: Uri = Uri.parse(source)
  private var closed = false
  private val sockets = mutableSetOf<Socket>()

  init {
    val match = requireNotNull(rootRoute.matchEntire(source))
    require(match.groupValues[4] == session)
    port = match.groupValues[1].toInt()
    require(port in 1..65535)
    cap = match.groupValues[2]
    kind = match.groupValues[3]
  }

  // Each player owns its socket set. Late reads from a released loader must
  // never acquire sockets from the next attempt, even on the same lease.
  fun newAttempt() = NativeSegment(session, source)

  override fun createDataSource(): DataSource = SegmentReader(this)

  /** Validate that a requested URI stays strictly within this session's loopback lease. */
  fun resolveTarget(uri: Uri): Pair<String, String> {
    if (uri.scheme != "http" || uri.host != "127.0.0.1" || uri.port != port) {
      throw IOException("forbidden host")
    }
    val path = uri.encodedPath ?: throw IOException("missing path")
    val prefix = "/$cap/"
    if (!path.startsWith(prefix)) throw IOException("invalid cap")
    val routeKind = path.removePrefix(prefix)
    val query = uri.encodedQuery ?: throw IOException("missing query")
    if (query == "native=$session") {
      if (routeKind != kind) throw IOException("root kind mismatch")
      return routeKind to "$path?$query"
    }
    if (kind == "hls" && (routeKind == "hls" || routeKind == "seg")) {
      val childPrefix = "native=$session&r="
      if (query.startsWith(childPrefix)) {
        val token = query.removePrefix(childPrefix)
        if (childToken.matches(token)) {
          return routeKind to "$path?$query"
        }
      }
    }
    throw IOException("forbidden lease uri")
  }

  @Synchronized
  fun acquire(): Socket {
    if (closed) throw IOException()
    return Socket(Proxy.NO_PROXY).also { sockets.add(it) }
  }

  @Synchronized
  fun drop(socket: Socket) {
    sockets.remove(socket)
    runCatching { socket.close() }
  }

  @Synchronized
  fun cancel() {
    closed = true
    for (socket in sockets) runCatching { socket.close() }
    sockets.clear()
  }

  fun connect(socket: Socket, target: String, rangeHeader: String?): BufferedInputStream {
    val loopback = InetAddress.getByAddress(byteArrayOf(127, 0, 0, 1))
    socket.soTimeout = 30000
    socket.connect(InetSocketAddress(loopback, port), 3000)
    val rangeLine = if (rangeHeader != null) "Range: $rangeHeader\r\n" else ""
    val request = "GET $target HTTP/1.1\r\nHost: 127.0.0.1:$port\r\n" +
      "${rangeLine}Accept-Encoding: identity\r\nConnection: close\r\n\r\n"
    socket.getOutputStream().write(request.toByteArray(Charsets.US_ASCII))
    return BufferedInputStream(socket.getInputStream(), 32768)
  }
}

@UnstableApi
private class SegmentReader(private val segment: NativeSegment) : BaseDataSource(true) {
  private var socket: Socket? = null
  private var input: BufferedInputStream? = null
  private var activeUri: Uri? = null
  private var routeKind: String = ""
  private var target: String = ""
  private var started = false
  private var position = 0L
  private var requestedLimit = -1L
  private var bytesRead = 0L
  private var total = -1L
  private var end = -1L

  override fun getUri(): Uri? = if (started) activeUri else null

  override fun open(dataSpec: DataSpec): Long {
    if (dataSpec.httpMethod != DataSpec.HTTP_METHOD_GET || dataSpec.position < 0) {
      throw IOException()
    }
    val (resolvedKind, resolvedTarget) = segment.resolveTarget(dataSpec.uri)
    if ((resolvedKind == "hls" || resolvedKind == "flv") && dataSpec.position != 0L) {
      throw IOException()
    }
    transferInitializing(dataSpec)
    activeUri = dataSpec.uri
    routeKind = resolvedKind
    target = resolvedTarget
    position = dataSpec.position
    requestedLimit = if (dataSpec.length != C.LENGTH_UNSET.toLong() && dataSpec.length >= 0) {
      dataSpec.length
    } else {
      -1L
    }
    bytesRead = 0L
    total = -1L
    end = -1L
    openWindow()
    started = true
    transferStarted(dataSpec)
    if (requestedLimit >= 0L) {
      return if (total >= 0L) minOf(requestedLimit, (total - position).coerceAtLeast(0L)) else requestedLimit
    }
    return if (total >= 0L) (total - position).coerceAtLeast(0L) else C.LENGTH_UNSET.toLong()
  }

  private fun openWindow() {
    disconnect()
    val s = segment.acquire()
    socket = s
    try {
      val rangeHeader = if (routeKind == "seg") {
        if (requestedLimit > 0L) {
          val remain = (requestedLimit - bytesRead).coerceAtLeast(1L)
          val last = position + remain - 1L
          "bytes=$position-$last"
        } else {
          "bytes=$position-"
        }
      } else {
        null
      }
      val stream = segment.connect(s, target, rangeHeader)
      val lines = readHeaders(stream)
      val status = lines.firstOrNull()?.split(' ')?.getOrNull(1) ?: throw IOException()
      var length: Long? = null
      var range: String? = null
      var chunked = false
      for (i in 1 until lines.size) {
        val colon = lines[i].indexOf(':')
        if (colon <= 0) continue
        val key = lines[i].substring(0, colon).trim().lowercase()
        val value = lines[i].substring(colon + 1).trim()
        when (key) {
          "content-length" -> length = value.toLongOrNull() ?: throw IOException()
          "content-range" -> range = value
          "transfer-encoding" -> if (value.contains("chunked", ignoreCase = true)) chunked = true
        }
      }
      if (chunked) throw IOException("unexpected chunked transfer")
      when (status) {
        "200" -> {
          if (position != 0L) throw IOException()
          if (length != null && length >= 0L) {
            total = length
            end = length
          } else {
            total = -1L
            end = -1L
          }
        }
        "206" -> {
          if (routeKind != "seg") throw IOException()
          val m = Regex("""bytes (\d+)-(\d+)/(\d+)""").matchEntire(range ?: "") ?: throw IOException()
          val first = m.groupValues[1].toLong()
          val last = m.groupValues[2].toLong()
          val size = m.groupValues[3].toLong()
          if (first != position || last < first || last >= size || (total >= 0 && total != size)) {
            throw IOException()
          }
          end = last + 1
          if (length != null && length != end - position) throw IOException()
          total = size
        }
        "416" -> {
          if (routeKind != "seg" || range != "bytes */$position" || total >= 0) throw IOException()
          total = position
          end = position
        }
        else -> throw IOException("http $status")
      }
      input = stream
    } catch (e: IOException) {
      disconnect()
      throw e
    }
  }

  private fun readHeaders(stream: BufferedInputStream): List<String> {
    val bytes = ByteArray(16384)
    var tail = 0
    for (i in bytes.indices) {
      val b = stream.read()
      if (b < 0) throw IOException()
      bytes[i] = b.toByte()
      tail = (tail shl 8) or b
      if (tail == 0x0d0a0d0a) return String(bytes, 0, i - 3, Charsets.US_ASCII).split("\r\n")
    }
    throw IOException()
  }

  override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
    if (length == 0) return 0
    if (requestedLimit >= 0L && bytesRead >= requestedLimit) return C.RESULT_END_OF_INPUT
    if (total >= 0L && position >= total) return C.RESULT_END_OF_INPUT
    if (end >= 0L && position == end) {
      if (routeKind != "seg") return C.RESULT_END_OF_INPUT
      openWindow()
    }
    var limit = if (end < 0L) length.toLong() else minOf(length.toLong(), end - position)
    if (requestedLimit >= 0L) {
      limit = minOf(limit, requestedLimit - bytesRead)
    }
    val toRead = limit.toInt().coerceAtLeast(0)
    if (toRead == 0) return C.RESULT_END_OF_INPUT
    val count = input?.read(buffer, offset, toRead) ?: throw IOException()
    if (count < 0) {
      if (end >= 0L) throw IOException()
      return C.RESULT_END_OF_INPUT
    }
    position += count
    bytesRead += count
    bytesTransferred(count)
    return count
  }

  private fun disconnect() {
    socket?.let { segment.drop(it) }
    socket = null
    input = null
  }

  override fun close() {
    disconnect()
    if (started) {
      started = false
      transferEnded()
    }
  }
}
