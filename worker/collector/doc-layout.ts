import type { AppleAPIResponse } from "./types";

// DocC articles have primary sections. An overview may have only an abstract
// and topic groups, or repeat those groups as link cards in its main section.
export function docLayout(value: unknown): "article" | "overview" | null {
	const doc = value as AppleAPIResponse | null;
	if (!doc?.metadata || typeof doc.metadata !== "object") return null;
	const sections = doc.primaryContentSections ?? [];
	if (!Array.isArray(sections)) return null;

	const cards = new Set<string>();
	for (const section of sections) {
		const kind = section?.kind ?? section?.type;
		if (!kind) return null;
		if (kind === "mentions") continue;
		if (kind !== "content") return "article";
		if (!Array.isArray(section.content)) return null;
		for (const block of section.content) {
			const type = block?.type ?? block?.kind;
			if (!type) return null;
			if (type !== "links") return "article";
			if (!Array.isArray(block.items)) return null;
			for (const id of block.items) cards.add(id);
		}
	}

	if (
		(doc.kind !== "symbol" && doc.kind !== "article") ||
		typeof doc.identifier?.url !== "string" ||
		!doc.identifier.url.startsWith("doc://") ||
		typeof doc.metadata.title !== "string" ||
		!doc.metadata.title.trim() ||
		(doc.topicSections != null && !Array.isArray(doc.topicSections)) ||
		(doc.abstract != null && !Array.isArray(doc.abstract)) ||
		(!doc.topicSections?.length && !doc.abstract?.length)
	)
		return null;
	if (!sections.length) return "overview";
	if (!cards.size) return null;
	// Never publish a partial list or a page consisting only of mentions.
	for (const group of doc.topicSections ?? []) {
		for (const id of group.identifiers ?? []) {
			if (doc.references?.[id]?.type === "topic") cards.delete(id);
		}
	}
	return cards.size === 0 ? "overview" : null;
}
