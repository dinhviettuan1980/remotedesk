package vn.tuandv.remotedesk.viewer

// RemoteDesk viewer for Android: a fullscreen WebView around the web viewer
// (the same page as in the browser), like the iPhone app. What the app adds
// over Chrome:
//  • no address bar; the system bars hide while a session is open;
//  • the keyboard opens by itself when a click lands in a remote text field
//    (Chrome only opens it from a tap, so there the page shows a button);
//  • the screen stays awake during a session;
//  • files from the remote machine are saved where you choose (Downloads…).
// The page sees window.RDAndroid and wraps it as window.rdNative (app.js).

import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.ActivityInfo
import android.graphics.Rect
import android.net.Uri
import android.net.http.SslError
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.view.View
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.view.inputmethod.InputMethodManager
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import java.io.File
import java.io.FileOutputStream

class MainActivity : Activity() {
    private val startUrl: Uri = Uri.parse(BuildConfig.SERVER)
    private val main = Handler(Looper.getMainLooper())
    private lateinit var web: WebView
    private var inSession = false
    private var keyboardOpen = false
    private var filePicked: ValueCallback<Array<Uri>>? = null

    // A file from the remote machine: the page streams it here in base64
    // chunks, then the user picks where it goes (no storage permission needed).
    private var saving: FileOutputStream? = null
    private var savedFile: File? = null
    private var savedName = ""
    private var savedMime = ""

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true) // chrome://inspect
        web = WebView(this)
        setContentView(web)
        setupWebView()
        watchKeyboard()
        if (savedInstanceState == null) checkWebView()
        if (savedInstanceState == null || web.restoreState(savedInstanceState) == null) web.loadUrl(startUrl.toString())
    }

    private fun setupWebView() {
        web.setBackgroundColor(0xFF000000.toInt())
        web.isVerticalScrollBarEnabled = false
        web.isHorizontalScrollBarEnabled = false
        web.overScrollMode = View.OVER_SCROLL_NEVER
        with(web.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false // the P2P <video> decodes off-screen
            // Pinch belongs to the remote screen, never to the page itself.
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            loadWithOverviewMode = false
            useWideViewPort = true
            cacheMode = WebSettings.LOAD_DEFAULT
            userAgentString = "$userAgentString RemoteDeskApp/${BuildConfig.VERSION_NAME}"
        }
        CookieManager.getInstance().setAcceptCookie(true) // persistent: log in once
        web.addJavascriptInterface(Bridge(), "RDAndroid")
        web.webViewClient = Client()
        web.webChromeClient = Chrome()
    }

    // The remote screen is decoded with WebCodecs: WebView (Chrome) 94 or newer.
    // Phones without Google Play updates may still have an older one.
    private fun checkWebView() {
        val pkg = WebView.getCurrentWebViewPackage() ?: return
        val major = pkg.versionName?.substringBefore('.')?.toIntOrNull() ?: return
        if (major >= MIN_WEBVIEW) return
        AlertDialog.Builder(this)
            .setTitle("Cần cập nhật Android System WebView")
            .setMessage("App dùng WebView của Android để hiện màn hình máy kia. Máy này đang có bản ${pkg.versionName}, cần bản $MIN_WEBVIEW trở lên.\n\nVào Google Play cập nhật “Android System WebView” (và Chrome), rồi mở lại app.")
            .setPositiveButton("Mở Google Play") { _, _ ->
                val id = pkg.packageName
                try { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=$id"))) }
                catch (_: ActivityNotFoundException) {
                    try { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("https://play.google.com/store/apps/details?id=$id"))) }
                    catch (_: ActivityNotFoundException) {}
                }
            }
            .setNegativeButton("Để sau", null)
            .show()
    }

    // MARK: session state: screen on + system bars hidden while #/d/<id> is open

    private fun onUrl(url: String?) {
        val frag = url?.let { Uri.parse(it).fragment } ?: ""
        val session = frag.startsWith("/d/")
        if (session == inSession) return
        inSession = session
        if (session) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        if (!session) requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        applyBars()
    }

    @Suppress("DEPRECATION")
    private fun applyBars() {
        if (Build.VERSION.SDK_INT >= 30) {
            val c = window.insetsController ?: return
            if (inSession) {
                c.systemBarsBehavior = WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                c.hide(WindowInsets.Type.systemBars())
            } else {
                c.show(WindowInsets.Type.systemBars())
            }
        } else {
            // No LAYOUT_* flags: the window keeps resizing for the keyboard.
            window.decorView.systemUiVisibility = if (inSession)
                View.SYSTEM_UI_FLAG_FULLSCREEN or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
            else 0
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus && inSession) applyBars() // back to fullscreen after a dialog / the share sheet
    }

    // MARK: keyboard. The window resizes for it (adjustResize), so the page's
    // viewport shrinks like in Chrome; the page still needs to know it is up.

    private fun watchKeyboard() {
        val minKb = (150 * resources.displayMetrics.density).toInt()
        web.viewTreeObserver.addOnGlobalLayoutListener {
            val open = if (Build.VERSION.SDK_INT >= 30) {
                web.rootWindowInsets?.isVisible(WindowInsets.Type.ime()) == true
            } else {
                val r = Rect()
                web.getWindowVisibleDisplayFrame(r)
                web.rootView.height - r.bottom > minKb
            }
            if (open != keyboardOpen) {
                keyboardOpen = open
                web.evaluateJavascript("window.rdKeyboardOpen = $open; window.dispatchEvent(new Event('rdkeyboard'));", null)
            }
        }
    }

    private fun showKeyboard() {
        web.requestFocus()
        val imm = getSystemService(INPUT_METHOD_SERVICE) as InputMethodManager
        imm.showSoftInput(web, InputMethodManager.SHOW_IMPLICIT)
        // The page focused its hidden textarea a moment ago; WebView may not
        // have handed the input connection over yet.
        main.postDelayed({ if (!keyboardOpen) imm.showSoftInput(web, 0) }, 250)
    }

    inner class Bridge {
        @JavascriptInterface fun version(): String = BuildConfig.VERSION_NAME

        @JavascriptInterface fun showKeyboard() { main.post { this@MainActivity.showKeyboard() } }

        // "landscape" while watching a computer (either way up), "auto" otherwise.
        @JavascriptInterface fun orientation(o: String) {
            main.post {
                requestedOrientation = if (o == "landscape") ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                else ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
            }
        }

        @JavascriptInterface fun saveStart(name: String, mime: String): Boolean {
            closeSave()
            return try {
                val f = File(cacheDir, "download.part")
                saving = FileOutputStream(f)
                savedFile = f
                savedName = name.replace(Regex("[/\\\\]"), "_").ifEmpty { "file" }
                savedMime = mime.ifEmpty { "application/octet-stream" }
                true
            } catch (e: Exception) { false }
        }

        @JavascriptInterface fun saveChunk(b64: String): Boolean = try {
            saving?.write(Base64.decode(b64, Base64.DEFAULT)); saving != null
        } catch (e: Exception) { closeSave(); false }

        @JavascriptInterface fun saveEnd() {
            val out = saving ?: return
            try { out.close() } catch (_: Exception) {}
            saving = null
            main.post { askWhereToSave() }
        }
    }

    private fun closeSave() {
        try { saving?.close() } catch (_: Exception) {}
        saving = null
    }

    private fun askWhereToSave() {
        val i = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = savedMime
            putExtra(Intent.EXTRA_TITLE, savedName)
        }
        try { startActivityForResult(i, REQ_SAVE) } catch (e: ActivityNotFoundException) {
            Toast.makeText(this, "Không mở được hộp thoại lưu file", Toast.LENGTH_LONG).show()
        }
    }

    @Deprecated("Activity result API needs AndroidX; this app has no dependencies")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        when (requestCode) {
            REQ_PICK -> {
                // Several files come back as ClipData, one as data.data.
                val uris = if (resultCode != RESULT_OK || data == null) null else {
                    val clip = data.clipData
                    if (clip != null) Array(clip.itemCount) { clip.getItemAt(it).uri }
                    else data.data?.let { arrayOf(it) }
                }
                filePicked?.onReceiveValue(uris)
                filePicked = null
            }
            REQ_SAVE -> {
                val src = savedFile
                val dst = data?.data
                if (resultCode == RESULT_OK && src != null && dst != null) {
                    Thread {
                        val ok = try {
                            contentResolver.openOutputStream(dst)?.use { o -> src.inputStream().use { it.copyTo(o) } } != null
                        } catch (e: Exception) { false }
                        src.delete()
                        main.post {
                            Toast.makeText(this, if (ok) "Đã lưu $savedName" else "Không lưu được $savedName", Toast.LENGTH_SHORT).show()
                        }
                    }.start()
                } else src?.delete()
            }
            else -> @Suppress("DEPRECATION") super.onActivityResult(requestCode, resultCode, data)
        }
    }

    // MARK: navigation

    inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, req: WebResourceRequest): Boolean {
            val url = req.url
            // Installers and other sites open in the browser. The relay's own
            // domain stays here: the site may sit behind a single sign-on page
            // on the parent domain (tuandv.id.vn for remote.tuandv.id.vn).
            val external = url.scheme !in setOf("http", "https") || !sameSite(url.host) ||
                (url.host == startUrl.host && (url.path ?: "").startsWith("/dl/"))
            if (external) {
                try { startActivity(Intent(Intent.ACTION_VIEW, url)) } catch (_: ActivityNotFoundException) {}
                return true
            }
            return false
        }

        override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) = onUrl(url)

        override fun onPageFinished(view: WebView, url: String?) {
            onUrl(url)
            CookieManager.getInstance().flush()
        }

        // Retry when offline at launch instead of leaving an error page.
        override fun onReceivedError(view: WebView, req: WebResourceRequest, err: WebResourceError) {
            if (req.isForMainFrame) main.postDelayed({ view.loadUrl(startUrl.toString()) }, 3000)
        }

        // A test relay on the LAN (-PrdServer=https://192.168.…) has a self-signed certificate.
        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
            val host = Uri.parse(error.url).host ?: ""
            if (host == startUrl.host && isPrivateHost(host)) handler.proceed() else handler.cancel()
        }

        // The renderer can be killed in the background: start over instead of a dead view.
        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            recreate()
            return true
        }
    }

    inner class Chrome : WebChromeClient() {
        override fun onShowFileChooser(view: WebView, cb: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
            filePicked?.onReceiveValue(null)
            filePicked = cb
            // Not params.createIntent(): with no accept= on the <input> its type
            // is empty and the picker greys every file out.
            val types = params.acceptTypes.filter { it.contains('/') }.distinct()
            val i = Intent(Intent.ACTION_GET_CONTENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = types.singleOrNull() ?: "*/*"
                if (types.size > 1) putExtra(Intent.EXTRA_MIME_TYPES, types.toTypedArray())
                putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.mode == FileChooserParams.MODE_OPEN_MULTIPLE)
            }
            return try { startActivityForResult(i, REQ_PICK); true } catch (e: ActivityNotFoundException) {
                filePicked = null; false
            }
        }
    }

    // The relay's host, its parent domain, and the parent's other subdomains.
    private fun sameSite(host: String?): Boolean {
        val h = host ?: return false
        val start = startUrl.host ?: return false
        if (h == start) return true
        val labels = start.split(".")
        if (labels.size < 3 || isPrivateHost(start)) return false
        val parent = labels.drop(1).joinToString(".")
        return h == parent || h.endsWith(".$parent")
    }

    private fun isPrivateHost(h: String): Boolean {
        val p = h.split(".").mapNotNull { it.toIntOrNull() }
        if (p.size != 4) return h.endsWith(".local")
        return p[0] == 10 || (p[0] == 192 && p[1] == 168) || (p[0] == 172 && p[1] in 16..31)
    }

    // Back: leave the session / admin page first, then the app.
    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (web.canGoBack()) web.goBack() else @Suppress("DEPRECATION") super.onBackPressed()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        web.saveState(outState)
    }

    override fun onPause() {
        super.onPause()
        CookieManager.getInstance().flush()
    }

    override fun onDestroy() {
        closeSave()
        web.destroy()
        super.onDestroy()
    }

    companion object {
        private const val REQ_PICK = 1
        private const val REQ_SAVE = 2
        private const val MIN_WEBVIEW = 94
    }
}
