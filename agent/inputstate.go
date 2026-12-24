package main

// Viewers in control mode see why their clicks and keys do nothing (agent
// 0.3.9+): no Accessibility permission on a Mac, the Windows lock screen or a
// UAC prompt the agent cannot reach, an admin window above the agent's rights.
// Checked every 2 s while someone watches; sent when it changes.

import (
	"log"
	"time"
)

func (a *Agent) startInputState() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.stateLast = "\x00" // a viewer just joined: tell it, even if nothing changed
	if a.stateQuit != nil {
		return
	}
	quit := make(chan struct{})
	a.stateQuit = quit
	go func() {
		t := time.NewTicker(2 * time.Second)
		defer t.Stop()
		for {
			a.checkInputState()
			select {
			case <-quit:
				return
			case <-t.C:
			}
		}
	}()
}

func (a *Agent) stopInputState() {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.stateQuit != nil {
		close(a.stateQuit)
		a.stateQuit = nil
	}
}

func (a *Agent) checkInputState() {
	code, app := inputBlocked()
	key := code + "|" + app
	a.mu.Lock()
	same := key == a.stateLast
	a.stateLast = key
	a.mu.Unlock()
	if same {
		return
	}
	if code != "" {
		log.Printf("input blocked: %s %s", code, app)
	}
	a.sendJSON(map[string]string{"t": "inputstate", "s": code, "app": app})
}
