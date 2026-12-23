package main

import (
	"bytes"
	"encoding/xml"
	"errors"
	"log"
	"os"
	"os/exec"
	"os/user"
	"regexp"
	"strconv"
	"strings"
)

func platformInit() {
	// Trigger the macOS permission prompts once; they're no-ops after the first time.
	if !screenAccess(true) {
		log.Printf("Screen Recording permission missing — grant it in System Settings › Privacy & Security, then restart the agent")
	}
	if !axAccess(true) {
		log.Printf("Accessibility permission missing — grant it in System Settings › Privacy & Security (needed for mouse/keyboard)")
	}
}

func attachConsole() {}

// capturePreflight fails fast instead of letting avfoundation hang without permission.
// macOS only re-reads the grant on process start, hence the restart hint.
func capturePreflight() error {
	if !screenAccess(false) {
		return errors.New("chưa có quyền Screen Recording")
	}
	return nil
}

func hideWindow(*exec.Cmd) {}

// restartSelf exits; launchd (KeepAlive) starts a fresh process, which also
// picks up newly granted permissions.
func restartSelf() { os.Exit(0) }

func platformEncoders() []string { return []string{"h264_videotoolbox", "libx264"} }

// avfoundationScreens maps CGGetActiveDisplayList order ("Capture screen N")
// to ffmpeg's avfoundation device indices. avfoundation indices shift when
// cameras or virtual displays come and go, so it is re-queried on every
// (re)start instead of cached: a stale index fails with "Invalid device index".
func avfoundationScreens(ff string) []string {
	cmd := exec.Command(ff, "-hide_banner", "-f", "avfoundation", "-list_devices", "true", "-i", "")
	var out bytes.Buffer
	cmd.Stderr = &out
	_ = cmd.Run()
	re := regexp.MustCompile(`\[(\d+)\] Capture screen (\d+)`)
	byScreen := map[int]string{}
	maxN := -1
	for _, m := range re.FindAllStringSubmatch(out.String(), -1) {
		n, _ := strconv.Atoi(m[2])
		byScreen[n] = m[1]
		if n > maxN {
			maxN = n
		}
	}
	screens := make([]string, maxN+1)
	for n, idx := range byScreen {
		screens[n] = idx
	}
	log.Printf("avfoundation screens: %v", screens)
	return screens
}

func platformPipelines(ff string, cfg *Config, encoders []string, sp StreamParams) []pipeline {
	screens := avfoundationScreens(ff)
	dev := ""
	if i := sp.disp.capIdx; i >= 0 && i < len(screens) && screens[i] != "" {
		dev = screens[i]
	} else {
		for _, d := range screens {
			if d != "" {
				dev = d
				break
			}
		}
	}
	if dev == "" {
		return nil // no "Capture screen" device: surface a clear error instead of guessing an index
	}
	var out []pipeline
	for _, pix := range []string{"nv12", ""} {
		for _, enc := range encoders {
			in := []string{"-f", "avfoundation", "-capture_cursor", "1", "-framerate", strconv.Itoa(sp.FPS)}
			if pix != "" {
				in = append(in, "-pixel_format", pix)
			}
			in = append(in, "-i", dev+":none")
			out = append(out, pipeline{capture: "avfoundation", encoder: enc, input: in})
		}
	}
	return out
}

func captureHint() string {
	return "macOS: cấp quyền Screen Recording + Accessibility cho remote-agent trong System Settings › Privacy & Security, rồi bấm “Khởi động lại agent”."
}

// keepAwake holds a caffeinate assertion (display + system) while a viewer is attached.
func keepAwake() func() {
	cmd := exec.Command("caffeinate", "-d", "-i", "-u")
	if err := cmd.Start(); err != nil {
		return func() {}
	}
	return func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	}
}

// notifyUser shows a macOS notification (attributed to Script Editor).
func notifyUser(msg string) {
	q := strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(msg)
	_ = exec.Command("osascript", "-e", `display notification "`+q+`" with title "RemoteDesk"`).Run()
}

// rebootMachine restarts the Mac.
//
// Without a password it asks macOS to restart like the Apple menu does (apps
// may ask to save; the first time macOS asks to allow controlling System
// Events). With FileVault on, the Mac then waits at the disk unlock screen
// and the agent cannot run, which from a phone looks like it shut down.
//
// With the signed-in user's password it does an authenticated restart
// (fdesetup authrestart): FileVault unlocks itself once, the Mac boots to the
// login window and the agent (LaunchAgent) comes back after login.
func rebootMachine(pw string) error {
	if pw == "" {
		out, err := exec.Command("osascript", "-e", `tell application "System Events" to restart`).CombinedOutput()
		if err != nil {
			return errors.New(firstLine(string(out)))
		}
		return nil
	}
	return authRestart(pw)
}

// shutdownMachine: like Apple menu → Shut Down; apps may ask to save.
func shutdownMachine() error {
	out, err := exec.Command("osascript", "-e", `tell application "System Events" to shut down`).CombinedOutput()
	if err != nil {
		return errors.New(firstLine(string(out)))
	}
	return nil
}

// authRestartUser: the user name to ask the password of when this Mac has
// FileVault on and supports an authenticated restart, else "".
func authRestartUser() string {
	if exec.Command("/usr/bin/fdesetup", "isactive").Run() != nil {
		return "" // FileVault off: a plain restart comes back by itself
	}
	out, err := exec.Command("/usr/bin/fdesetup", "supportsauthrestart").Output()
	if err != nil || strings.TrimSpace(string(out)) != "true" {
		return ""
	}
	u, err := user.Current()
	if err != nil {
		return ""
	}
	return u.Username
}

// authRestart runs "fdesetup authrestart" as root via AppleScript's
// "with administrator privileges" (user name + password, no dialog). The
// password never appears on a command line: the AppleScript goes to osascript
// on stdin, and fdesetup reads its plist from a 0600 file that is deleted
// before fdesetup starts (it reads it through an open descriptor).
func authRestart(pw string) error {
	u, err := user.Current()
	if err != nil {
		return err
	}
	plist := `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Username</key><string>` + xmlEscape(u.Username) +
		`</string><key>Password</key><string>` + xmlEscape(pw) + `</string></dict></plist>`
	f, err := os.CreateTemp("", "rd-authrestart-*.plist")
	if err != nil {
		return err
	}
	path := f.Name()
	defer os.Remove(path)
	if err := f.Chmod(0o600); err != nil {
		f.Close()
		return err
	}
	if _, err := f.WriteString(plist); err != nil {
		f.Close()
		return err
	}
	f.Close()
	as := func(s string) string { return `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(s) + `"` }
	sh := "exec 3<" + shQuote(path) + " && rm -f " + shQuote(path) + " && /usr/bin/fdesetup authrestart -inputplist <&3"
	script := "do shell script " + as(sh) + " user name " + as(u.Username) + " password " + as(pw) + " with administrator privileges"
	cmd := exec.Command("osascript", "-")
	cmd.Stdin = strings.NewReader(script)
	out, err := cmd.CombinedOutput()
	if err != nil {
		msg := firstLine(string(out))
		if strings.Contains(msg, "-60005") || strings.Contains(strings.ToLower(msg), "password") {
			return errors.New("sai mật khẩu Mac")
		}
		if msg == "" {
			msg = err.Error()
		}
		return errors.New(msg)
	}
	return nil
}

func xmlEscape(s string) string {
	var b strings.Builder
	_ = xml.EscapeText(&b, []byte(s))
	return b.String()
}

func shQuote(s string) string { return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'" }

func clipboardRead() (string, error) {
	cmd := exec.Command("pbpaste")
	cmd.Env = append(os.Environ(), "LANG=en_US.UTF-8") // launchd jobs have no LANG; without it non-ASCII is mangled
	out, err := cmd.Output()
	return string(out), err
}

func clipboardWrite(text string) error {
	cmd := exec.Command("pbcopy")
	cmd.Stdin = strings.NewReader(text)
	cmd.Env = append(os.Environ(), "LANG=en_US.UTF-8")
	return cmd.Run()
}

// lockScreen: the system shortcut Ctrl+Cmd+Q. The lock screen stays in this
// session, so the viewer can still see it and type the password.
func lockScreen(a *Agent) error {
	a.inMu.Lock()
	defer a.inMu.Unlock()
	keys := []string{"ControlLeft", "MetaLeft", "KeyQ"}
	for _, k := range keys {
		a.input.Key(k, true)
	}
	for i := len(keys) - 1; i >= 0; i-- {
		a.input.Key(keys[i], false)
	}
	return nil
}
