import type { DocChangeEventItem } from "./doc-updates";

// State only what was observed. Labels, URL availability and indexing dates
// cannot establish SDK release dates or platform-wide API availability.
export function changeNote(event: DocChangeEventItem) {
	const flags = event.change_flags;
	switch (event.change_kind) {
		case "added":
			return {
				en: "This documentation page was indexed for the first time.",
				zh: "首次收录这篇文档。",
			};
		case "video_added":
			return {
				en: "This video transcript was added to the index.",
				zh: "首次收录这段视频的文字稿。",
			};
		case "removed":
			return {
				en: "The documentation URL returned HTTP 404 or 410.",
				zh: "文档地址返回 HTTP 404 或 410。",
			};
		case "deprecated":
			return {
				en: "The documentation now includes a deprecation notice.",
				zh: "文档新增了弃用标记。",
			};
		case "beta_changed":
			return flags.beta_removed
				? { en: "The beta label was removed from this page.", zh: "文档移除了 Beta 标记。" }
				: { en: "The page now carries a beta label.", zh: "文档新增了 Beta 标记。" };
		case "signature_changed": {
			const platforms = [...(flags.platforms_added ?? []), ...(flags.platforms_changed ?? [])];
			const declaration = flags.declaration_changed;
			if (platforms.length)
				return {
					en: `The ${declaration ? "declaration and availability notes" : "availability notes"} changed for ${platforms.join(", ")}.`,
					zh: `${platforms.join("、")} 的${declaration ? "声明和" : ""}可用性信息有变动。`,
				};
			return { en: "The documented declaration changed.", zh: "文档中的声明有变动。" };
		}
		case "content_revised": {
			const add = flags.topics_added ?? 0,
				removed = flags.topics_removed ?? 0;
			if (add + removed)
				return {
					en: `${add} topic links added and ${removed} removed.`,
					zh: `主题链接新增 ${add} 条，移除 ${removed} 条。`,
				};
			if (flags.lines_added || flags.lines_removed)
				return {
					en: `${flags.lines_added ?? 0} lines added and ${flags.lines_removed ?? 0} removed.`,
					zh: `文档新增 ${flags.lines_added ?? 0} 行，删除 ${flags.lines_removed ?? 0} 行。`,
				};
			return { en: "The documentation was revised.", zh: "文档内容有修订。" };
		}
	}
}
