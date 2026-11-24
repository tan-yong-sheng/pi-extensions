// The page's boot: wait for magpie's window, then go to the service.
//
// This file is loaded with <script src="boot.js"> on purpose. Magpie serves
// a page's HTML to a browser as one document and inlines the page's own
// scripts, allowing them by hash (internal/gui/pageinline.go). A script
// written inline in the HTML has no such hash, so the frame's CSP
// (`script-src` without 'unsafe-inline') refuses to run it: the page would
// sit at "Opening the skill drafts service…" forever. A file Magpie can read
// is inlined and allowed.
//
// The frame cannot fetch anything itself (`connect-src 'none'`), so the
// documented way into the plugin's local service is to navigate the frame to
// it. magpie.service is that address when the page is served to a browser;
// in the desktop window it is empty because the service runs on this
// computer, and 127.0.0.1 is then the right address.
(async () => {
	const status = document.getElementById("status");
	try {
		await magpie.ready;
		const service = magpie.service || "http://127.0.0.1:48371/";
		// The browser page lives at <service>/app/, so its relative API
		// calls go to <service>/api/…
		location.replace(service.replace(/\/?$/, "/") + "app/");
	} catch (err) {
		if (status) {
			status.textContent =
				"Could not reach magpie: " + (err && err.message ? err.message : String(err));
		}
	}
})();
