/**
 * Lightweight zero-dependency HTML-to-Markdown extractor for static official pages
 * (e.g., developer.apple.com/help/app-store-connect/*, developer.apple.com/app-store/*).
 */

export interface ExtractedHtmlPage {
	title: string | null;
	markdown: string;
}

const MIN_SUBSTANTIVE_LENGTH = 250;
const MAX_MARKDOWN_LENGTH = 180_000;

const NAMED_ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
	ndash: "–",
	mdash: "—",
	rsquo: "'",
	lsquo: "'",
	rdquo: '"',
	ldquo: '"',
	hellip: "...",
	copy: "©",
	reg: "®",
	trade: "™",
	bull: "•",
	middot: "·",
};

export function decodeHtmlEntities(input: string): string {
	return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, code: string) => {
		if (code.startsWith("#x") || code.startsWith("#X")) {
			const cp = Number.parseInt(code.slice(2), 16);
			return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
		}
		if (code.startsWith("#")) {
			const cp = Number.parseInt(code.slice(1), 10);
			return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
		}
		return NAMED_ENTITIES[code.toLowerCase()] ?? match;
	});
}

function stripTags(html: string): string {
	return decodeHtmlEntities(html.replace(/<[^>]+>/g, " "))
		.replace(/\s+/g, " ")
		.trim();
}

function resolveHref(href: string, baseUrl: string): string {
	try {
		const u = new URL(decodeHtmlEntities(href.trim()), baseUrl);
		return u.protocol === "http:" || u.protocol === "https:" ? u.href : "";
	} catch {
		return "";
	}
}

function selectPrimaryRegion(html: string): string {
	// Prefer <article> inside <main>, then <main>, then <article>, then <body>.
	const mainMatch = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
	const region = mainMatch ? mainMatch[1] : html;
	const articleMatch = region.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
	if (articleMatch && articleMatch[1].length >= 400) return articleMatch[1];
	if (mainMatch) return mainMatch[1];
	const bodyMatch = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
	return bodyMatch ? bodyMatch[1] : html;
}

export function extractHtmlMarkdown(html: string, pageUrl: string): ExtractedHtmlPage | null {
	if (!html || html.length < 300) return null;

	const rawTitle = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
	const title = rawTitle ? stripTags(rawTitle) || null : null;

	let body = selectPrimaryRegion(html);

	// Remove non-content chrome and embedded code/templates.
	body = body
		.replace(/<!--[\s\S]*?-->/g, "")
		.replace(
			/<(script|style|noscript|template|svg|iframe|nav|header|footer|aside|form|button)\b[^>]*>[\s\S]*?<\/\1>/gi,
			"\n",
		);

	// Preserve fenced code blocks before stripping inner tags.
	const codeBlocks: string[] = [];
	body = body.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_match, inner: string) => {
		const code = decodeHtmlEntities(
			inner
				.replace(/<br\s*\/?>/gi, "\n")
				.replace(/<\/?(?:code|span|div)[^>]*>/gi, "")
				.replace(/<[^>]+>/g, ""),
		).replace(/^\n+|\n+$/g, "");
		if (!code) return "\n";
		const token = `@@CODEBLOCK_${codeBlocks.length}@@`;
		codeBlocks.push(`\n\n\`\`\`\n${code}\n\`\`\`\n\n`);
		return token;
	});

	// Convert inline code, headings, links, lists, paragraphs, and table cells.
	body = body
		.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) => {
			const text = stripTags(inner);
			return text ? `\`${text.replace(/`/g, "\\`")}\`` : "";
		})
		.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level: string, inner: string) => {
			const text = stripTags(inner);
			return text ? `\n\n${"#".repeat(Number(level))} ${text}\n\n` : "\n";
		})
		.replace(
			/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
			(_m, href: string, inner: string) => {
				const text = stripTags(inner);
				if (!text) return "";
				if (href.startsWith("#") || href.startsWith("javascript:")) return text;
				const resolved = resolveHref(href, pageUrl);
				return resolved ? `[${text}](${resolved})` : text;
			},
		)
		.replace(/<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, (_m, inner: string) => {
			const text = stripTags(inner);
			return text ? `**${text}**` : "";
		})
		.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner: string) => {
			const text = decodeHtmlEntities(inner.replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, " "))
				.replace(/\s+/g, " ")
				.trim();
			return text ? `\n- ${text}` : "";
		})
		.replace(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi, (_m, inner: string) => {
			const cells = [...inner.matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi)]
				.map((c) => stripTags(c[1]))
				.filter(Boolean);
			return cells.length ? `\n| ${cells.join(" | ")} |` : "";
		})
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<\/(?:p|div|section|blockquote|ul|ol|dl|dt|dd|table|figure|figcaption)>/gi, "\n\n")
		.replace(/<[^>]+>/g, " ");

	let markdown = decodeHtmlEntities(body)
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n[ \t]+/g, "\n")
		.replace(/[ \t]{2,}/g, " ")
		.replace(/\n{3,}/g, "\n\n")
		.trim();

	for (const [idx, block] of codeBlocks.entries()) {
		markdown = markdown.replace(`@@CODEBLOCK_${idx}@@`, block);
	}
	markdown = markdown.replace(/\n{3,}/g, "\n\n").trim();

	if (markdown.length < MIN_SUBSTANTIVE_LENGTH) return null;
	if (
		markdown.length < 1500 &&
		/(?:enable javascript|javascript is required|access denied|just a moment|verify you are human)/i.test(
			markdown,
		)
	) {
		return null;
	}

	if (markdown.length > MAX_MARKDOWN_LENGTH) {
		markdown = `${markdown.slice(0, MAX_MARKDOWN_LENGTH).trimEnd()}\n\n[Truncated]`;
	}

	return { title, markdown };
}
