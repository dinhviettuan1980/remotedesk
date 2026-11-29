package main

// System mode (agent 0.3.5+): the RemoteDeskAgent service starts the agent as
// SYSTEM inside the console session (-system). Unlike the old logon task, a
// SYSTEM process can open the Winlogon desktop, so the agent keeps streaming
// and typing on the lock screen, UAC prompts and the sign-in screen after a
// reboot. Two things follow the "input desktop" (the one on screen):
//   - ffmpeg is started on it (lpDesktop), and restarted when it changes;
//   - SendInput runs on one OS thread that SetThreadDesktop()s onto it.

import (
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// systemMode: started by the service (-system), running as SYSTEM.
var systemMode bool

func setSystemMode(on bool) { systemMode = on }

var (
	procOpenInputDesktop   = user32.NewProc("OpenInputDesktop")
	procCloseDesktop       = user32.NewProc("CloseDesktop")
	procSetThreadDesktop   = user32.NewProc("SetThreadDesktop")
	procGetUserObjectInfoW = user32.NewProc("GetUserObjectInformationW")
	inputOnce              sync.Once
	inputCalls             = make(chan func(), 64)
)

const (
	desktopGenericRead = 0x80000000
	desktopGenericAll  = 0x10000000
	uoiName            = 2
)

func openInputDesktop(access uintptr) uintptr {
	h, _, _ := procOpenInputDesktop.Call(0, 0, access)
	return h
}

// inputDesktopName: "Default", "Winlogon", "Screen-saver"…, or "" when it
// cannot be opened (a normal user while the machine is locked).
func inputDesktopName() string {
	h := openInputDesktop(desktopGenericRead)
	if h == 0 {
		return ""
	}
	defer procCloseDesktop.Call(h)
	var buf [128]uint16
	var n uint32
	if r, _, _ := procGetUserObjectInfoW.Call(h, uoiName, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)*2), uintptr(unsafe.Pointer(&n))); r == 0 {
		return ""
	}
	return windows.UTF16ToString(buf[:])
}

// onInputDesktop runs f on a thread attached to the input desktop (system
// mode), so SendInput / GetGUIThreadInfo reach the lock screen too.
func onInputDesktop(f func()) {
	if !systemMode {
		f()
		return
	}
	inputOnce.Do(func() { go inputWorker() })
	done := make(chan struct{})
	inputCalls <- func() { f(); close(done) }
	<-done
}

func inputWorker() {
	runtime.LockOSThread() // never unlocked: this thread's desktop follows the screen
	cur := ""
	var curH uintptr
	for f := range inputCalls {
		if name := inputDesktopName(); name != "" && name != cur {
			if h := openInputDesktop(desktopGenericAll); h != 0 {
				if r, _, err := procSetThreadDesktop.Call(h); r != 0 {
					if curH != 0 {
						procCloseDesktop.Call(curH)
					}
					log.Printf("input: now on desktop %q", name)
					cur, curH = name, h
				} else {
					log.Printf("input: SetThreadDesktop(%s): %v", name, err)
					procCloseDesktop.Call(h)
				}
			}
		}
		f()
	}
}

// captureDesktop: the desktop ffmpeg must run on ("winsta0\Winlogon"…), or ""
// to start it the usual way.
func captureDesktop() string {
	if !systemMode {
		return ""
	}
	if n := inputDesktopName(); n != "" {
		return `winsta0\` + n
	}
	return ""
}

// desktopSwitched: the screen moved to another desktop (lock, unlock, UAC).
func desktopSwitched(desk string) bool {
	n := inputDesktopName()
	return n != "" && !strings.EqualFold(`winsta0\`+n, desk)
}

// deskProc is a child started with CreateProcess directly: os/exec cannot set
// STARTUPINFO.lpDesktop.
type deskProc struct {
	mu         sync.Mutex
	h          windows.Handle
	closed     bool
	stdout     *os.File
	stderrDone chan struct{}
}

func (p *deskProc) Kill() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return nil
	}
	return windows.TerminateProcess(p.h, 1)
}

func (p *deskProc) Wait() error {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil
	}
	h := p.h
	p.mu.Unlock()
	windows.WaitForSingleObject(h, windows.INFINITE)
	select {
	case <-p.stderrDone:
	case <-time.After(2 * time.Second):
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	var code uint32
	_ = windows.GetExitCodeProcess(h, &code)
	windows.CloseHandle(h)
	p.closed = true
	p.stdout.Close()
	if code != 0 {
		return fmt.Errorf("exit status %d", code)
	}
	return nil
}

// spawnOnDesktop starts exe on the given desktop with stdout piped back and
// stderr copied into stderr. Only the three std handles are inherited.
func spawnOnDesktop(exe string, args []string, desk string, stderr io.Writer) (capProc, io.ReadCloser, error) {
	sa := &windows.SecurityAttributes{InheritHandle: 1}
	sa.Length = uint32(unsafe.Sizeof(*sa))
	var outR, outW, errR, errW windows.Handle
	if err := windows.CreatePipe(&outR, &outW, sa, 0); err != nil {
		return nil, nil, err
	}
	if err := windows.CreatePipe(&errR, &errW, sa, 0); err != nil {
		windows.CloseHandle(outR)
		windows.CloseHandle(outW)
		return nil, nil, err
	}
	nul, err := windows.CreateFile(windows.StringToUTF16Ptr("NUL"), windows.GENERIC_READ,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, sa, windows.OPEN_EXISTING, 0, 0)
	closeAll := func() {
		for _, h := range []windows.Handle{outR, outW, errR, errW, nul} {
			if h != 0 && h != windows.InvalidHandle {
				windows.CloseHandle(h)
			}
		}
	}
	if err != nil {
		nul = 0
		closeAll()
		return nil, nil, err
	}
	// Our ends must not leak into this or any other child.
	_ = windows.SetHandleInformation(outR, windows.HANDLE_FLAG_INHERIT, 0)
	_ = windows.SetHandleInformation(errR, windows.HANDLE_FLAG_INHERIT, 0)

	attrs, err := windows.NewProcThreadAttributeList(1)
	if err != nil {
		closeAll()
		return nil, nil, err
	}
	defer attrs.Delete()
	inherit := []windows.Handle{nul, outW, errW}
	if err := attrs.Update(windows.PROC_THREAD_ATTRIBUTE_HANDLE_LIST, unsafe.Pointer(&inherit[0]), uintptr(len(inherit))*unsafe.Sizeof(inherit[0])); err != nil {
		closeAll()
		return nil, nil, err
	}
	si := &windows.StartupInfoEx{}
	si.Cb = uint32(unsafe.Sizeof(*si))
	si.Flags = windows.STARTF_USESTDHANDLES | windows.STARTF_USESHOWWINDOW
	si.ShowWindow = windows.SW_HIDE
	si.StdInput, si.StdOutput, si.StdErr = nul, outW, errW
	si.Desktop = windows.StringToUTF16Ptr(desk)
	si.ProcThreadAttributeList = attrs.List()

	cmdline := windows.ComposeCommandLine(append([]string{exe}, args...))
	var pi windows.ProcessInformation
	err = windows.CreateProcess(windows.StringToUTF16Ptr(exe), windows.StringToUTF16Ptr(cmdline), nil, nil, true,
		windows.CREATE_NO_WINDOW|windows.EXTENDED_STARTUPINFO_PRESENT, nil, nil, &si.StartupInfo, &pi)
	// The child has its copies now (or failed): close ours of its ends.
	windows.CloseHandle(outW)
	windows.CloseHandle(errW)
	windows.CloseHandle(nul)
	if err != nil {
		windows.CloseHandle(outR)
		windows.CloseHandle(errR)
		return nil, nil, fmt.Errorf("CreateProcess on %s: %w", desk, err)
	}
	windows.CloseHandle(pi.Thread)

	p := &deskProc{h: pi.Process, stdout: os.NewFile(uintptr(outR), "ffmpeg-stdout"), stderrDone: make(chan struct{})}
	errF := os.NewFile(uintptr(errR), "ffmpeg-stderr")
	go func() {
		_, _ = io.Copy(stderr, errF)
		errF.Close()
		close(p.stderrDone)
	}()
	return p, p.stdout, nil
}

// consoleUserToken: the token of whoever is signed in at the console (system
// mode only; the caller closes it).
func consoleUserToken() (windows.Token, error) {
	var t windows.Token
	sess := windows.WTSGetActiveConsoleSessionId()
	if sess == 0xFFFFFFFF {
		return 0, errors.New("no console session")
	}
	if err := windows.WTSQueryUserToken(sess, &t); err != nil {
		return 0, fmt.Errorf("no one signed in: %w", err)
	}
	return t, nil
}

// userHome: the signed-in user's profile, also in system mode (where
// os.UserHomeDir would be SYSTEM's profile).
func userHome() (string, error) {
	if !systemMode {
		return os.UserHomeDir()
	}
	t, err := consoleUserToken()
	if err != nil {
		return "", err
	}
	defer t.Close()
	return t.GetUserProfileDirectory()
}

// userTempDir: a temp folder the signed-in user can read (files pasted into
// their clipboard live there).
func userTempDir() string {
	if systemMode {
		if home, err := userHome(); err == nil {
			d := filepath.Join(home, "AppData", "Local", "Temp")
			if st, err := os.Stat(d); err == nil && st.IsDir() {
				return d
			}
		}
	}
	return os.TempDir()
}

// userSysProcAttr: run a helper as the signed-in user (system mode), hidden.
func userSysProcAttr() (*syscall.SysProcAttr, []string, func(), error) {
	t, err := consoleUserToken()
	if err != nil {
		return nil, nil, func() {}, err
	}
	env, _ := t.Environ(false)
	return &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNoWindow, Token: syscall.Token(t)}, env, func() { t.Close() }, nil
}
