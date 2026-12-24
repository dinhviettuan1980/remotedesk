package main

// inputBlocked: without Accessibility the posted events go nowhere.
func inputBlocked() (code, app string) {
	if !axAccess(false) {
		return "noaccess", ""
	}
	return "", ""
}
