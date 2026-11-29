package main

import "os/exec"

// runInUserSession starts a helper program as the signed-in user. The logon
// task agent already is that user; in system mode the helper gets the console
// user's token (no one signed in → error).
func runInUserSession(exe string, args []string) error {
	cmd := exec.Command(exe, args...)
	if !systemMode {
		hideWindow(cmd)
		return cmd.Start()
	}
	attr, env, done, err := userSysProcAttr()
	defer done()
	if err != nil {
		return err
	}
	cmd.SysProcAttr, cmd.Env = attr, env
	return cmd.Start()
}
