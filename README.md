# RemoteDesk

Điều khiển máy tính từ xa cho cá nhân: Mac công ty ⇄ Windows ở nhà, qua relay trên VPS. Không hỏi mật khẩu mỗi lần kết nối. Mã truy cập chỉ nhập một lần, trình duyệt nhớ 1 năm.

```
 Máy bị điều khiển                       VPS 103.163.216.32                      Máy điều khiển
┌──────────────────────┐   wss (443)   ┌──────────────────────────┐   wss (443)   ┌───────────────────┐
│ remote-agent (Go)    │──────────────►│ nginx + TLS              │◄──────────────│ Chrome / Edge     │
│  ffmpeg: chụp màn    │  H.264 frames │ relay (Node, :8790)      │  JSON input   │  WebCodecs decode │
│  hình → H.264 (HW)   │◄──────────────│  ghép 1 agent ↔ 1 viewer │──────────────►│  canvas + phím/   │
│  SendInput / CGEvent │  phím, chuột  │  chỉ chuyển tiếp byte    │   video       │  chuột            │
└──────────────────────┘               └──────────────────────────┘               └───────────────────┘
```

**P2P (WebRTC)**: khi mạng cho phép, video (RTP), âm thanh (Opus) và input (data channel) đi thẳng agent ⇄ viewer qua UDP; relay chỉ làm signaling. Khi hai đầu không đục lỗ được (NAT đối xứng ở công ty), media đi qua TURN (coturn trên VPS, UDP 3478). Phiên luôn bắt đầu qua relay và tự quay về relay nếu P2P không được. Thanh trạng thái hiện `relay` / `P2P` / `P2P LAN` / `P2P TURN`. Tài liệu kỹ thuật đầy đủ: [docs/RemoteDesk-TaiLieuKyThuat.pdf](docs/RemoteDesk-TaiLieuKyThuat.pdf).

- **Agent** ([agent/](agent/)) tự kết nối ra ngoài, nên không cần mở port hay NAT.
  - Chỉ chạy ffmpeg khi có viewer kết nối.
  - macOS: capture bằng `avfoundation`, nén bằng `h264_videotoolbox`, điều khiển bằng CGEvent. Âm thanh hệ thống: ScreenCaptureKit (macOS 13+, dùng quyền Screen Recording).
  - Windows: capture bằng `ddagrab` (dự phòng `gdigrab`), nén bằng nvenc / qsv / amf (dự phòng libx264), điều khiển bằng SendInput. Âm thanh hệ thống: WASAPI loopback trên thiết bị phát mặc định.
  - Âm thanh: agent thu PCM rồi đưa ffmpeg dạng WAV qua stdin, ffmpeg nén `libopus` (có trong ffmpeg Homebrew và bản gyan.dev essentials).
- **Relay** ([relay/server.js](relay/server.js)) không giải mã video, tốn khoảng 50 MB RAM. Khi viewer nhận chậm, relay bỏ frame cho tới keyframe kế tiếp.
- **Viewer** ([relay/public/](relay/public/)) là trang web, máy điều khiển không cần cài gì.
  - Phím được gửi theo vị trí vật lý (`KeyboardEvent.code`).
  - **Gõ tiếng Việt** bằng bộ gõ của **máy điều khiển** (agent 0.3.1+): bộ gõ macOS (Telex/VNI), Windows IME, Unikey/EVKey/GoTiengViet. Viewer giữ focus ở một ô nhập ẩn để bộ gõ ghép chữ, rồi gửi chữ đã ghép (`{"t":"txt"}`); agent gõ chữ đó bằng `SendInput` + `KEYEVENTF_UNICODE` (Windows) / `CGEventKeyboardSetUnicodeString` (Mac), nên vào được cả ô nhập của app Electron/WebView. Khi đó **tắt bộ gõ ở máy bị điều khiển**. Từ đang ghép (bộ gõ macOS chỉ chốt khi hết từ) hiện ở vị trí con trỏ chữ. Agent cũ hơn 0.3.1: như trước, bộ gõ ở máy kia gõ.
  - "Phím…" → **Gõ nội dung clipboard**: gõ từng ký tự thay vì dán, cho màn hình đăng nhập, console máy ảo, ô không cho dán (agent 0.3.1+).
  - Có tuỳ chọn đổi ⌘ ⇄ Ctrl khi điều khiển khác hệ điều hành.
  - Clipboard đồng bộ hai chiều.
  - Chuyển file hai chiều: copy file rồi ⌘V/Ctrl+V vào màn hình máy kia; kéo thả; nút 📁 để duyệt và tải file của máy kia (agent 0.2.2+).
  - **Nhiều màn hình** (agent 0.2.6+): ô 🖥 trên thanh công cụ (chỉ hiện khi máy kia có từ 2 màn hình) chọn màn hình để xem. Chuột, bàn phím và vị trí con trỏ chữ theo màn hình đang xem. Trình duyệt nhớ lựa chọn theo từng máy, giống zoom.
  - **Chất lượng tự động** (mặc định): viewer đo mất gói / số frame nhận được, luôn giữ 1080p; mạng xấu thì hạ xuống 15 fps (cùng bitrate với 720p nhưng chữ vẫn nét) và nâng lại 30 fps sau một phút ổn định. Đã ở 15 fps mà đường TURN vẫn mất gói thì bỏ TURN trong phiên đó (P2P trực tiếp nếu được, không thì relay). Agent 0.3.0 tự chuyển sang keyframe mỗi giây khi P2P liên tục mất hình.
  - **Clipboard ảnh** (agent 0.3.0+): chụp màn hình rồi ⌘V/Ctrl+V vào máy kia là dán ảnh; ảnh copy ở máy kia vào thẳng clipboard máy này.
  - Nút **⏻ Tắt máy** cạnh mỗi máy Windows / Mac trên trang danh sách (agent 0.3.8+, không cần vào phiên; relay `POST /api/agents/shutdown`), và "Phím…" → "Tắt máy kia" trong phiên. Máy bật "confirm" (hỏi cho phép) bỏ qua lệnh này khi chưa có ai cho phép. Tắt rồi thì phải bật tại chỗ.
  - Nút **🔒 Khoá màn hình** (trong ⋯ trên điện thoại): Mac gửi Ctrl+⌘+Q (agent nào cũng được, cần chế độ 🖱 Điều khiển); Windows cần agent 0.3.7+ (gọi `LockWorkStation`, vì Win+L không gửi giả lập được). Windows chạy agent trong phiên người dùng sẽ không thấy / mở khoá được màn hình khoá từ xa, nên trang hỏi lại trước khi khoá.
  - **Báo vì sao không điều khiển được** (agent 0.3.9+, `inputstate.go`): khi có người xem, agent kiểm tra mỗi 2 giây và gửi `{t:'inputstate', s, app}` khi đổi. `noaccess` = Mac thiếu quyền Accessibility; `secure` = Windows không ở chế độ hệ thống mà màn hình khoá / đăng nhập / UAC đang hiện; `elevated` = cửa sổ trên cùng có integrity cao hơn agent (UIPI chặn). Viewer ở chế độ 🖱 hiện dải cảnh báo vàng (✕ để ẩn tới khi trạng thái đổi).
  - **Điện thoại**: nút **⌘ / Ctrl** trên thanh công cụ ghim hàng phím dưới màn hình mà không cần bật bàn phím: Chép, Cắt, Dán, Hoàn tác, Chọn hết, Tìm, ⌘Tab / Alt+Tab, Đóng tab, ⌫, ↵ (tự dùng ⌘ cho Mac, Ctrl cho Windows) cùng hàng Esc/Tab/Ctrl/Alt/⌘/⇧/mũi tên. Hai ngón vuốt nhanh rồi thả thì cuộn trôi tiếp, chậm dần (chạm lại để dừng). Chạm trực tiếp hiện vòng tròn chỗ click / chỗ bắt đầu cuộn (cam = click phải). Windows nhận cuộn theo nguyên nấc (100px viewer = 120 WHEEL_DELTA) vì nhiều phần mềm bỏ qua lượng cuộn nhỏ hơn 1 nấc.
  - Menu "Phím…" (agent 0.3.0+): **Khởi động lại máy kia**; bật/tắt **thông báo trên máy kia khi có người xem** (mặc định tắt, lưu trong `config.json` của máy đó).
  - **Âm thanh** (agent 0.2.6+): nút 🔇/🔊, mặc định tắt; agent chỉ thu tiếng khi có viewer đang bật. Opus 96 kbps, đi qua relay (WebSocket) hoặc track WebRTC khi P2P. Ngoài thời gian truyền: nén khoảng 20 ms, viewer đệm khoảng 60 ms. Cần WebCodecs `AudioDecoder` giải được Opus (Chrome/Edge, app Windows); trình duyệt không có thì nút bị ẩn.

## Bảo mật

Mỗi token (mã truy cập) là một nhóm máy: admin tạo mã, máy cài bằng mã nào thì vào nhóm đó, và ai đăng nhập bằng mã đó thì thấy và điều khiển mọi máy trong nhóm. Trong một nhóm mọi người dùng chung mã, không phân biệt quản lý / thành viên.

- **Admin**: `REMOTE_TOKEN` trong `relay/.env` trên VPS (bản sao ở `.env` local, không commit). Admin tạo / đổi mã / khoá / xoá người dùng ở trang `#/admin`, nhưng không thấy máy của họ.
- **Người dùng**: lưu ở `data/users.json` trên VPS (ngoài thư mục deploy, quyền 0600). Bấm "Copy tin nhắn gửi họ" để gửi mã + link bộ cài chung.
- Agent gửi token trong header.
- Trình duyệt nhập token một lần, sau đó giữ cookie HttpOnly (id người dùng + HMAC của token, không phải token). Đổi mã hoặc khoá thì cookie, máy và phiên đang xem của người đó bị ngắt ngay.
- **Bộ cài dùng chung, không chứa mã**: ai cũng tải được (kể cả từ trang đăng nhập). Khi cài, bộ cài hỏi mã truy cập và kiểm tra với relay (`/api/token-check`); máy đã cài thì để trống để giữ nhóm cũ, nhập mã khác để chuyển nhóm. Link có `?t=` (và cập nhật agent từ xa) vẫn mang sẵn mã và cài không cần hỏi.
- Đăng nhập sai 10 lần thì IP bị khoá 15 phút. nginx cũng giới hạn tốc độ `/login`.
- WebSocket của viewer kiểm tra Origin.
- **Hỏi trước khi cho xem** (agent 0.3.3+, tuỳ chọn từng máy): thêm `"confirm": true` vào `config.json` của máy đó rồi khởi động lại agent. Mỗi phiên, máy đó hiện hộp thoại "… muốn xem và điều khiển máy này. Cho phép?"; 30 giây không trả lời là từ chối. Chưa được phép thì agent không chụp màn hình, không nhận phím/chuột, không gửi clipboard/file/âm thanh; từ chối thì viewer thoát ra. Chỉ sửa được tại máy (viewer không tắt được). Người vào sau trong một phiên đã được phép chỉ được báo, không hỏi lại. Đừng bật trên máy không có người ngồi.
- **Cảnh báo máy offline** (tuỳ chọn): đặt `ALERT_TELEGRAM_TOKEN` (bot) + `ALERT_TELEGRAM_CHAT` trong `relay/.env` rồi restart relay. Máy mất kết nối quá `ALERT_AFTER_MIN` phút (mặc định 5) thì nhắn một tin, có lại thì nhắn thêm một tin. Chỉ máy thuộc `ALERT_TENANTS` (mặc định `admin`).

Lộ token nghĩa là người khác điều khiển được các máy của token đó. Token người dùng: bấm "Đổi mã" trên trang admin rồi cài lại máy. Token admin: sửa `.env` trên VPS, restart relay, rồi cài lại các máy của admin.

## Cài đặt

Mở `https://remote.tuandv.id.vn`, tải bộ cài (trang đăng nhập, hoặc sau khi đăng nhập: **Cài RemoteDesk lên máy tính**), chạy, nhập **mã truy cập** khi được hỏi. Mỗi hệ điều hành có 2 lựa chọn:

| | Chỉ agent | Agent + App |
|---|---|---|
| Máy được điều khiển | ✓ | ✓ |
| App RemoteDesk để điều khiển máy khác | — (dùng trình duyệt / iPhone) | ✓ Desktop + Start Menu (Win) / Applications (Mac) |
| Windows | `/dl/RemoteDesk-Agent-Setup.exe` | `/dl/RemoteDesk-Setup.exe` |
| macOS | `/dl/RemoteDesk-Agent-Installer.pkg` | `/dl/RemoteDesk-Installer.pkg` |
| Dòng lệnh (mang sẵn mã) | `curl … install.sh?t=…&app=0 \| bash` / `RemoteDesk-Agent-Setup.cmd` | `curl … install.sh?t=… \| bash` / `RemoteDesk-Setup.cmd` |

- Windows: agent + ffmpeg vào `C:\ProgramData\RemoteDesk`, chạy bằng Task Scheduler khi đăng nhập (quyền cao nhất), tắt sleep khi cắm điện.
- macOS: agent là `~/Library/Application Support/RemoteDesk/RemoteDesk.app` (LaunchAgent); cần cấp **Screen Recording** + **Accessibility** cho RemoteDesk. Bộ cài chỉ thay agent khi có bản mới (so hash), nên chạy lại không làm mất quyền.
- App điều khiển: `viewer-win/` (Go + WebView2) và `viewer-mac/` (Swift + WKWebView) — cửa sổ bọc trang viewer; trên Mac ⌘W/⌘Q/⌘T được gửi sang máy kia.
  - App Windows, bấm ⛶ khi đang 🖱 Điều khiển: cửa sổ phủ cả màn hình (ẩn taskbar, thanh công cụ thu lên mép trên). Phím Windows, Alt+Tab, Alt+Esc, Ctrl+Esc, Alt+Space gửi sang máy kia. **Ctrl+Alt+Enter** để thoát. Không chặn được Ctrl+Alt+Del và Win+L.
- **App điều khiển cho Android** ([viewer-android/](viewer-android/), Kotlin, Android 8+, tên "RD Điều khiển"): WebView toàn màn hình bọc trang viewer, như app iPhone. Link tải công khai: GitHub Release `android-viewer-<version>` (https://github.com/dinhviettuan1980/remotedesk/releases/latest/download/RemoteDesk-Viewer-Android.apk), vì từ 2026-12-07 cả site relay nằm sau cổng SSO `tuandv.id.vn` (nginx `snippets/sso-gate.conf`, chỉ `/ws/` và `/api/token-check` mở). Bản trên relay `/dl/RemoteDesk-Viewer-Android.apk` (trang đăng nhập và mục "Cài RemoteDesk lên máy tính") chỉ tải được sau khi đăng nhập SSO. APK không chứa mã, app hỏi mã khi đăng nhập; trang SSO (tên miền cha và các tên miền con) mở ngay trong app, site khác và link `/dl/` mở bằng trình duyệt. Khác với Chrome: ẩn thanh hệ thống trong phiên, xoay ngang khi bấm ⋯ → ⟳ Xoay ngang (app 0.2.0+, trang gọi `RDAndroid.orientation`; mặc định dọc, nhớ theo từng máy), giữ màn hình sáng, tự mở bàn phím khi click trúng ô chữ ở máy kia, file tải từ máy kia lưu qua hộp thoại "Lưu" của Android, Back thoát phiên. Trang web nhận app qua `window.RDAndroid` (bọc thành `window.rdNative` ở đầu `app.js`). Cần WebView 94+ (WebCodecs); bản cũ hơn thì app nhắc cập nhật "Android System WebView" trên Google Play. Thử với relay khác: `./gradlew assembleDebug -PrdServer=http://10.0.2.2:8799/` (bản debug cho phép http). Khác app agent ([android-agent/](android-agent/), để điều khiển chính điện thoại), cùng khoá ký.
- Điện thoại: dùng trình duyệt hoặc app ở trên. Mặc định màn hình là **touchpad** (kéo = di chuột, chạm = click, chạm 2 ngón / giữ = click phải, giữ rồi kéo = kéo thả, 2 ngón = cuộn, chụm 2 ngón = zoom); đổi sang "chạm trực tiếp" ở ⋯ → ☝. Nút ⌨ mở bàn phím kèm hàng phím Esc / Tab / Ctrl / Alt / ⌘ / ⇧ / mũi tên (Ctrl/Alt/⌘/⇧ dính cho phím kế tiếp, chạm đúp để khoá). Xoay ngang thì thanh công cụ tự ẩn, chạm ▾ ở mép trên để hiện.

`remote-agent -check` để tự kiểm tra trên máy; log ở `agent.log` cạnh `config.json`.

### Raspberry Pi (tab 🍓 Pi)

Pi chạy agent riêng ([pi-agent/](pi-agent/), Go, không cgo), tự kết nối **ra** relay như các máy khác, nên quản lý được Pi sau NAT / 4G mà không cần IP public hay chung mạng. Trang Pi (`#/pi/<id>`, [relay/public/pi.js](relay/public/pi.js)) có:

- **Tổng quan**: model, OS, uptime, tải CPU, nhiệt độ, RAM / swap / thẻ nhớ, IP, Wi‑Fi (SSID, dBm), nguồn (`vcgencmd get_throttled`), đồng bộ giờ, dịch vụ lỗi. Tự làm mới mỗi 5 giây.
- **Dịch vụ**: dịch vụ / timer systemd, những cái trong `watch` (mặc định `linh-dia-viet*`, `ld-*`, `remotedesk-pi`, `ssh`, `NetworkManager`, `bluetooth`, `bluealsa*`, `mosquitto`) và cái đang lỗi lên đầu. Restart / Start / Stop / Log (`journalctl`, 300 dòng) / Status. Không cho Stop / Disable `remotedesk-pi` và `NetworkManager` (mất đường quản lý).
- **Thiết bị**: USB, sound card, camera, Bluetooth đang kết nối, mạng / route, cổng đang mở, kết nối ra ngoài, nguồn & nhiệt.
- **Terminal**: shell qua pty ([xterm.js](relay/public/vendor/)), đăng nhập bằng `shellUser` (mặc định user uid 1000, tức user có sudo trên Pi OS). Hàng phím Esc / Tab / Ctrl / ^C / mũi tên cho điện thoại.
- **Khởi động lại Pi**, **Cập nhật agent** (tải `dist/pi-agent-linux-<arch>`, chạy thử, thay file; systemd khởi động lại).

Cài: tab Pi → **Thêm Pi**, chạy lệnh trên Pi (một lần, qua SSH): `curl -fsSL "https://remote.tuandv.id.vn/install-pi.sh?t=<mã>" | sudo bash`, hoặc bỏ `?t=` để Pi hỏi mã. Hỗ trợ arm64 (Pi 3/4/5, Zero 2), armv6 (Pi Zero / 1, Pi OS 32-bit) và amd64. Agent chạy bằng root (`remotedesk-pi.service`, `Restart=always`); cấu hình `/etc/remotedesk-pi/config.json` (0600). Id cố định lúc cài (hostname + 6 ký tự machine-id) nên đổi hostname không thành máy mới; agent không mở cổng nào trên Pi. Log: `journalctl -u remotedesk-pi -f`. Phiên mở trang Pi được ghi vào lịch sử truy cập và Pi offline thì có cảnh báo Telegram như các máy khác.

### Điện thoại Android (tab 📱 Điện thoại)

App RemoteDesk cho Android ([android-agent/](android-agent/), Kotlin, Android 8+) là một agent như máy tính: tự kết nối **ra** relay (`os=android`), nên điện thoại sau NAT / 4G vẫn điều khiển được từ trình duyệt, iPhone hay app Mac / Windows.

- **Màn hình**: MediaProjection → H.264 bằng bộ nén phần cứng (MediaCodec), cùng khung `[1][flags][ts][Annex B]` như agent máy tính, nên viewer giải mã như thường. Chỉ chụp khi có người xem; tối đa 720p dọc, 15 fps. Chỉ qua relay (không P2P: app trả `rtc` kèm `err`).
- **Điều khiển**: dịch vụ Trợ năng ([InputService.kt](android-agent/app/src/main/java/vn/tuandv/remotedesk/android/InputService.kt)). `md`→`mm`→`mu` thành một cử chỉ (chạm / giữ / vuốt / giữ rồi kéo), cuộn = vuốt ngắn, chuột phải = Back. `txt` ghi vào ô đang focus; Backspace, mũi tên, Ctrl/⌘+A/C/V/X. Viewer: chạm trực tiếp, thanh ◁ ○ ▢ 🔔 ☀ 📷 (IP Webcam) dưới màn hình (`{"t":"nav"}`, `{"t":"launch","pkg"}`).
- **Tự hồi phục**: chạy lại sau khi khởi động máy / cập nhật (`BOOT_COMPLETED`, `MY_PACKAGE_REPLACED`). Quyền chụp màn hình: Android 8–9 có ô "Không hiển thị lại"; máy khác thì dịch vụ Trợ năng tự bấm "Bắt đầu ngay" trên hộp thoại của chính app. Giữ CPU / Wi‑Fi thức (máy cắm sạc 24/7). Khoá màn hình phải là Vuốt / Không.
- **Cập nhật**: nút Cập nhật trên danh sách máy → app tải `dist/RemoteDesk-Android.apk`, cài qua PackageInstaller (Trợ năng bấm "Cài đặt"). Cần bật "Cài ứng dụng không rõ nguồn" cho RemoteDesk một lần (bước 4 trong app).
- **Loa BirdMonitor** (tuỳ chọn trong app): thay trang `/speaker` trên Chrome, đúng giao thức của nó: `wss://birdmonitor.tuandv.id.vn/ws?role=speaker`, nhận `play` / `stop`, tải trọn file rồi phát (loa ngoài, `USAGE_MEDIA`, không đụng micro), trả `hello` / `started` / `ended` / `error`, `battery` lúc kết nối và mỗi 60 giây.
- **Camera + micro BirdMonitor** (tuỳ chọn trong app, thay IP Webcam + Tailscale + ADB): nối ra `wss://…/ws?role=camera` cùng server/token với Loa. Server bật hình JPEG khi có người xem (`video`), xin ảnh lẻ (`shot`), nhận micro PCM 16-bit liên tục (`audio`), đổi camera/zoom/lấy nét, tắt màn hình (Android 9+), chỉnh âm lượng; app báo pin, nhiệt độ, màn hình mỗi 30 giây. Ổ Tapo (sạc, đèn) được server bật/tắt qua đường hầm TCP trong app — chỉ cổng 80, chỉ trong subnet Wi‑Fi của điện thoại. Cần cấp quyền Camera + Micro (bước 5) và tắt IP Webcam.

Cài: tab Điện thoại → **Thêm điện thoại Android** → mở link APK bằng trình duyệt của điện thoại → cài → nhập mã truy cập → 4 bước cấp quyền trong app. APK không chứa mã nên tải công khai được. Build: `scripts/build.sh` (cần Android SDK + JDK 17); khoá ký ở `~/.android/remotedesk-release.{jks,properties}`, **ngoài repo, phải giữ lại**: APK ký bằng khoá khác thì điện thoại không cài đè được. CI không có khoá nên bỏ qua APK và không ghi đè APK trên VPS.

**Cập nhật agent**: trang danh sách máy hiện "có bản mới" và nút **Cập nhật** cạnh máy chạy bản cũ (Windows 0.2.1+, Mac 0.2.3+), không cần vào phiên. Trong phiên: "Phím…" → "Cập nhật agent". Từ 0.3.3 agent **tự cập nhật**: 10 phút sau khi chạy rồi cứ 6 giờ một lần, nếu `dist/agent-version.txt` trên relay mới hơn và không có ai đang xem thì tự cài. Mỗi bản chỉ thử một lần (`autoUpdateTried` trong `config.json`); `"autoUpdate": false` để tắt. **Lịch sử truy cập**: mục cuối trang danh sách máy (ai xem máy nào, lúc nào, bao lâu, từ thiết bị / IP nào).

## Phát triển & deploy

```bash
./scripts/build.sh                 # test + build agent (Windows exe, macOS universal, Pi linux, Android APK agent + viewer) → relay/dist
SSHPASS=… ./scripts/deploy.sh      # build + rsync relay + restart systemd
SSHPASS=… ./scripts/deploy.sh --setup   # lần đầu: token, nginx, certbot
```

**GitHub Actions** ([.github/workflows/build.yml](.github/workflows/build.yml)): mỗi lần push lên `main`, test trên Windows và chạy `scripts/build.sh` trên runner macOS (artifact `dist-<version>`, giữ 14 ngày). Push tag `v<version>` (khớp `version` trong `agent/main.go`) thì deploy thêm `relay/public` + `relay/dist` lên VPS (không restart; sửa `server.js` vẫn dùng `deploy.sh`). Deploy cần secrets `MAC_CERT_P12` + `MAC_CERT_PASSWORD` (chứng chỉ Apple Development, base64) và `DEPLOY_SSH_KEY`; thiếu chứng chỉ thì **không deploy**, vì agent Mac ký ad-hoc sẽ mất quyền Screen Recording / Accessibility khi các máy tự cập nhật.

## Giới hạn hiện tại

- Xem một màn hình mỗi lần; mọi người đang xem cùng một máy thấy cùng màn hình (agent chỉ nén một luồng).
- Windows: chưa điều khiển được màn hình khoá, UAC, Ctrl+Alt+Del (agent chạy trong phiên người dùng; Mac thì mở khoá được vì màn hình khoá vẫn thuộc phiên đó). Nếu máy khởi động lại, agent chỉ chạy sau khi đăng nhập, nên bật tự đăng nhập. Màn hình nối vào card đồ hoạ thứ hai không chụp được bằng `ddagrab`; agent dùng `gdigrab` cho màn hình đó.
- Âm thanh chỉ một chiều (máy bị điều khiển → viewer), chưa có micro. Mac cần macOS 13 trở lên. Trình duyệt không giải được Opus bằng `AudioDecoder` (một số bản Safari / iPhone) thì không có nút 🔊.
- Trên Mac, trình duyệt giữ lại một số phím tắt (⌘Tab, ⌘Q). Bấm ⛶ để vào toàn màn hình, Chrome/Edge sẽ khoá phím hệ thống, hoặc dùng menu "Phím…".
