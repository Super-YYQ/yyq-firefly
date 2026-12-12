// biome-ignore lint/suspicious/noShadowRestrictedNames: <toString from mdast-util-to-string>
import { toString } from "mdast-util-to-string";

/* Use the post's first non-empty text paragraph as the excerpt */
export function remarkExcerpt() {
	return (tree, { data }) => {
		let excerpt = "";
		for (const node of tree.children) {
			if (node.type !== "paragraph") {
				continue;
			}
			const candidate = toString(node, { includeHtml: false }).trim();
			if (!candidate) {
				continue;
			}
			excerpt = candidate;
			break;
		}
		data.astro.frontmatter.excerpt = excerpt;
	};
}
