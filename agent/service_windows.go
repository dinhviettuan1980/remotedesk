package main

// The RemoteDeskAgent service (remote-agent.exe -service, LocalSystem, auto
// start) does no remote work itself: it keeps one agent running as SYSTEM in
// the active console session ("remote-agent.exe -system"), restarts it when it
// exits, and moves it when the console session changes (sign-out, fast user
// switching). It runs before anyone signs in, so a rebooted machine is
// reachable at the sign-in screen without Autologon.

import (
	"fmt"
	"log"
	"os"
	"path/filepath"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
)

const serviceName = "RemoteDeskAgent"

func runService() {
	exe, err := os.Executable()
	if err != nil {
		os.Exit(1)
	}
	dir := filepath.Dir(exe)
	setupLog(dir, "service.log", false)
	log.Printf("remote-agent %s service starting", version)
	isSvc, err := svc.IsWindowsService()
	if err != nil || !isSvc {
		log.Printf("-service: not started by the service manager; supervising in the foreground")
		superviseAgent(exe, dir, make(chan struct{}))
		return
	}
	if err := svc.Run(serviceName, &agentService{exe: exe, dir: dir}); err != nil {
		log.Printf("service: %v", err)
	}
}

type agentService struct{ exe, dir string }

func (s *agentService) Execute(_ []string, req <-chan svc.ChangeRequest, st chan<- svc.Status) (bool, uint32) {
	st <- svc.Status{State: svc.StartPending}
	stop := make(chan struct{})
	done := make(chan struct{})
	go func() {
		superviseAgent(s.exe, s.dir, stop)
		close(done)
	}()
	st <- svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
	for c := range req {
		switch c.Cmd {
		case svc.Interrogate:
			st <- c.CurrentStatus
		case svc.Stop, svc.Shutdown:
			st <- svc.Status{State: svc.StopPending}
			close(stop)
			select {
			case <-done:
			case <-time.After(10 * time.Second):
			}
			log.Printf("service stopped")
			return false, 0
		}
	}
	return false, 0
}

// child is one agent process, in a job so that killing it also kills its ffmpeg.
type child struct {
	proc, job windows.Handle
	sess      uint32
	started   time.Time
}

func (c *child) exited() (bool, uint32) {
	if ev, _ := windows.WaitForSingleObject(c.proc, 0); ev != windows.WAIT_OBJECT_0 {
		return false, 0
	}
	var code uint32
	_ = windows.GetExitCodeProcess(c.proc, &code)
	return true, code
}

func (c *child) close(kill bool) {
	if kill {
		_ = windows.TerminateJobObject(c.job, 0)
		windows.WaitForSingleObject(c.proc, 5000)
	}
	windows.CloseHandle(c.proc)
	windows.CloseHandle(c.job) // KILL_ON_JOB_CLOSE: also ends ffmpeg left behind
}

func superviseAgent(exe, dir string, stop <-chan struct{}) {
	var cur *child
	defer func() {
		if cur != nil {
			cur.close(true)
		}
	}()
	backoff := time.Second
	var next time.Time
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		sess := windows.WTSGetActiveConsoleSessionId()
		if cur != nil {
			if gone, code := cur.exited(); gone {
				ran := time.Since(cur.started)
				cur.close(false)
				cur = nil
				if ran < 30*time.Second {
					if backoff *= 2; backoff > 30*time.Second {
						backoff = 30 * time.Second
					}
				} else {
					backoff = time.Second
				}
				log.Printf("agent exited (code %d) after %s; restarting in %s", code, ran.Round(time.Second), backoff)
				next = time.Now().Add(backoff)
			} else if sess != 0xFFFFFFFF && sess != cur.sess {
				log.Printf("console session %d → %d: moving the agent", cur.sess, sess)
				cur.close(true)
				cur = nil
				next = time.Time{}
			}
		}
		if cur == nil && sess != 0xFFFFFFFF && time.Now().After(next) {
			c, err := launchInSession(exe, dir, sess)
			if err != nil {
				log.Printf("start agent in session %d: %v", sess, err)
				next = time.Now().Add(5 * time.Second)
			} else {
				log.Printf("agent started in session %d (pid %d)", sess, mustPid(c.proc))
				cur = c
			}
		}
		select {
		case <-stop:
			return
		case <-tick.C:
		}
	}
}

func mustPid(h windows.Handle) uint32 {
	pid, _ := windows.GetProcessId(h)
	return pid
}

// launchInSession starts "exe -system" as SYSTEM in session sess, on
// winsta0\default, inside a fresh kill-on-close job.
func launchInSession(exe, dir string, sess uint32) (*child, error) {
	var self windows.Token
	if err := windows.OpenProcessToken(windows.CurrentProcess(), windows.TOKEN_ALL_ACCESS, &self); err != nil {
		return nil, fmt.Errorf("OpenProcessToken: %w", err)
	}
	defer self.Close()
	var tok windows.Token
	if err := windows.DuplicateTokenEx(self, windows.MAXIMUM_ALLOWED, nil, windows.SecurityImpersonation, windows.TokenPrimary, &tok); err != nil {
		return nil, fmt.Errorf("DuplicateTokenEx: %w", err)
	}
	defer tok.Close()
	if err := windows.SetTokenInformation(tok, windows.TokenSessionId, (*byte)(unsafe.Pointer(&sess)), 4); err != nil {
		return nil, fmt.Errorf("SetTokenInformation(session): %w", err)
	}

	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return nil, fmt.Errorf("CreateJobObject: %w", err)
	}
	info := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{}
	info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info))); err != nil {
		windows.CloseHandle(job)
		return nil, fmt.Errorf("SetInformationJobObject: %w", err)
	}

	si := &windows.StartupInfo{}
	si.Cb = uint32(unsafe.Sizeof(*si))
	si.Desktop = windows.StringToUTF16Ptr(`winsta0\default`)
	si.Flags = windows.STARTF_USESHOWWINDOW
	si.ShowWindow = windows.SW_HIDE
	var pi windows.ProcessInformation
	cmdline := windows.ComposeCommandLine([]string{exe, "-system"})
	if err := windows.CreateProcessAsUser(tok, windows.StringToUTF16Ptr(exe), windows.StringToUTF16Ptr(cmdline), nil, nil, false,
		windows.CREATE_NO_WINDOW|windows.CREATE_SUSPENDED, nil,
		windows.StringToUTF16Ptr(dir), si, &pi); err != nil {
		windows.CloseHandle(job)
		return nil, fmt.Errorf("CreateProcessAsUser: %w", err)
	}
	if err := windows.AssignProcessToJobObject(job, pi.Process); err != nil {
		log.Printf("AssignProcessToJobObject: %v (ffmpeg may outlive a restart)", err)
	}
	if _, err := windows.ResumeThread(pi.Thread); err != nil {
		log.Printf("ResumeThread: %v", err)
	}
	windows.CloseHandle(pi.Thread)
	return &child{proc: pi.Process, job: job, sess: sess, started: time.Now()}, nil
}
