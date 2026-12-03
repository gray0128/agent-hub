import type { Components } from "react-markdown";

export type MarkdownHrefKind = "external" | "safe-local" | "downgrade";

export function classifyMarkdownHref(href?: string): MarkdownHrefKind {
  const trimmed = typeof href === "string" ? href.trim() : "";
  if (!trimmed) {
    return "downgrade";
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return "external";
  }
  if (/^mailto:/i.test(trimmed) || trimmed.startsWith("#") || trimmed.startsWith("/?")) {
    return "safe-local";
  }
  return "downgrade";
}

export const MARKDOWN_COMPONENTS: Components = {
  a({ node: _node, href, children, ...props }) {
    const kind = classifyMarkdownHref(href);
    if (kind === "downgrade") {
      return (
        <code className="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em] text-foreground">
          {children}
        </code>
      );
    }
    if (kind === "external") {
      return (
        <a href={href} target="_blank" rel="noopener noreferrer" {...props}>
          {children}
        </a>
      );
    }
    return (
      <a href={href} {...props}>
        {children}
      </a>
    );
  },
  table({ children, ...props }) {
    return (
      <div
        tabIndex={0}
        role="region"
        aria-label="数据表格"
        className="ahub-table-scroll"
      >
        <table {...props}>{children}</table>
      </div>
    );
  }
};
