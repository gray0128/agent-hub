import { memo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { MARKDOWN_COMPONENTS } from "./markdown-components";

export const MARKDOWN_REMARK_PLUGINS = [remarkGfm];

export interface MarkdownContentProps {
  content: string;
}

/**
 * Memoized Markdown renderer with module-stable plugin and component tables
 * so keystrokes or unrelated sibling updates never re-parse unchanged messages.
 */
export const MarkdownContent = memo(function MarkdownContent({
  content
}: MarkdownContentProps) {
  return (
    <ReactMarkdown
      remarkPlugins={MARKDOWN_REMARK_PLUGINS}
      components={MARKDOWN_COMPONENTS}
    >
      {content}
    </ReactMarkdown>
  );
});
