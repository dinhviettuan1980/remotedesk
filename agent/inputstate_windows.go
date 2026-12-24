package main

import (
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	procGetForegroundWindow      = user32.NewProc("GetForegroundWindow")
	procGetWindowThreadProcessId = user32.NewProc("GetWindowThreadProcessId")
)

// inputBlocked:
//   - "secure": the lock screen, sign-in or a UAC prompt is up, and the agent
//     (not in system mode) cannot reach that desktop;
//   - "elevated": the window in front runs with more rights than the agent,
//     and Windows (UIPI) drops input sent to it. app is its program.
func inputBlocked() (code, app string) {
	if !systemMode {
		if n := inputDesktopName(); n == "" || !strings.EqualFold(n, "Default") {
			return "secure", ""
		}
	}
	own := tokenIntegrity(windows.GetCurrentProcessToken())
	if own == 0 || own >= 0x4000 { // SYSTEM reaches everything
		return "", ""
	}
	hwnd, _, _ := procGetForegroundWindow.Call()
	if hwnd == 0 {
		return "", ""
	}
	var pid uint32
	procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	if pid == 0 {
		return "", ""
	}
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return "", "" // cannot tell
	}
	defer windows.CloseHandle(h)
	name := ""
	var buf [windows.MAX_PATH]uint16
	n := uint32(len(buf))
	if windows.QueryFullProcessImageName(h, 0, &buf[0], &n) == nil {
		name = filepath.Base(windows.UTF16ToString(buf[:n]))
	}
	var t windows.Token
	if windows.OpenProcessToken(h, windows.TOKEN_QUERY, &t) != nil {
		return "", ""
	}
	defer t.Close()
	if lvl := tokenIntegrity(t); lvl > own {
		return "elevated", name
	}
	return "", ""
}

// tokenIntegrity: the mandatory label's RID (0x2000 medium, 0x3000 high,
// 0x4000 system), 0 if unknown.
func tokenIntegrity(t windows.Token) uint32 {
	var n uint32
	windows.GetTokenInformation(t, windows.TokenIntegrityLevel, nil, 0, &n)
	if n == 0 {
		return 0
	}
	b := make([]byte, n)
	if windows.GetTokenInformation(t, windows.TokenIntegrityLevel, &b[0], n, &n) != nil {
		return 0
	}
	sid := (*windows.Tokenmandatorylabel)(unsafe.Pointer(&b[0])).Label.Sid
	c := sid.SubAuthorityCount()
	if c == 0 {
		return 0
	}
	return sid.SubAuthority(uint32(c - 1))
}
