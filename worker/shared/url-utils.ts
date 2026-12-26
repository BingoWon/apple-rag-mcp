const APPLE_DEVELOPER = "https://developer.apple.com";

export function isDocCPage(url: URL): boolean {
	return (
		url.origin === APPLE_DEVELOPER &&
		/^\/(?:documentation|design\/human-interface-guidelines)(?:\/|$)/i.test(url.pathname)
	);
}

// Apple's streaming specifications are static HTML, including former DocC pages.
export function isStreamingSpec(url: URL) {
	return (
		url.origin === APPLE_DEVELOPER &&
		!url.username &&
		!url.password &&
		!url.search &&
		/^\/streaming\/[a-z0-9-]+\.html$/.test(url.pathname)
	);
}
export function normalizeAppleUrl(input: string): string | null {
	if (!input || input.length > 2048 || /[\\\s\uFEFF]|%ef%bb%bf/i.test(input)) return null;
	try {
		const url = new URL(input, APPLE_DEVELOPER);
		const path = url.pathname.toLowerCase().replace(/\/+$/, "");
		if (
			url.origin !== APPLE_DEVELOPER ||
			url.username ||
			url.password ||
			(!/^\/(?:documentation|design)(?:\/|$)/.test(path) && !isStreamingSpec(url)) ||
			/https?:\/|developer\.apple\.com|\/documentation\/.*\/documentation\//.test(path)
		)
			return null;
		const canonical = APPLE_DEVELOPER + path;
		return canonical.length <= 2048 ? canonical : null;
	} catch {
		return null;
	}
}
