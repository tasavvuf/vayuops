"use client";

import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
} from "@/components/ui/code-block";
import { useHighlightedCode } from "@/hooks/use-highlighted-code";
import { cn } from "@/lib/utils";

/**
 * AI Elements CodeBlock wired to the local Shiki hook.
 *
 * The hook returns one React node per line; wrapping each in CodeBlockLine
 * keeps line numbers and wrapping working the same as the stock component.
 */
export function HighlightedCode({
  code,
  language,
  title,
  lineNumbers = false,
  wrap = false,
  className,
  contentClassName,
}: {
  code: string;
  language: string;
  title?: React.ReactNode;
  lineNumbers?: boolean;
  wrap?: boolean;
  className?: string;
  contentClassName?: string;
}) {
  const lines = useHighlightedCode(code, language);

  return (
    <CodeBlock className={className}>
      {title ? (
        <CodeBlockHeader>
          <CodeBlockTitle>{title}</CodeBlockTitle>
          <CodeBlockActions>
            <CodeBlockCopyButton value={code} aria-label="Copy code" />
          </CodeBlockActions>
        </CodeBlockHeader>
      ) : null}
      <CodeBlockContent
        lineNumbers={lineNumbers}
        wrap={wrap}
        className={cn("max-h-80", contentClassName)}
      >
        {lines.map((line, index) => (
          <CodeBlockLine key={index}>{line}</CodeBlockLine>
        ))}
      </CodeBlockContent>
    </CodeBlock>
  );
}
