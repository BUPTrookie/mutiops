import type { ReactNode } from 'react';
import {
  parseMarkdownBlocks,
  parseMarkdownInlines,
  type MarkdownBlock,
  type MarkdownInline,
} from '../lib/markdown';

const SAFE_LINK_URL_RE = /^https?:\/\//i;

const HEADING_CLASS: Record<1 | 2 | 3 | 4, string> = {
  1: 'md-h md-h1',
  2: 'md-h md-h2',
  3: 'md-h md-h3',
  4: 'md-h md-h4',
};

export interface MarkdownContentProps {
  content: string;
  className?: string;
}

function renderInlines(nodes: readonly MarkdownInline[]): ReactNode[] {
  return nodes.map((node, index) => {
    switch (node.type) {
      case 'text':
        return node.text;
      case 'code':
        return (
          <code key={`code-${index}`} className="md-inline-code">
            {node.text}
          </code>
        );
      case 'strong':
        return <strong key={`strong-${index}`}>{renderInlines(node.children)}</strong>;
      case 'em':
        return <em key={`em-${index}`}>{renderInlines(node.children)}</em>;
      case 'link':
        if (!SAFE_LINK_URL_RE.test(node.url)) return node.text;
        return (
          <a
            key={`link-${index}`}
            className="md-link"
            href={node.url}
            target="_blank"
            rel="noreferrer noopener"
          >
            {node.text}
          </a>
        );
      case 'mention':
        return (
          <span
            key={`mention-${index}`}
            className={`mesh-mention${node.name === 'user' || node.name === 'all' ? ' special' : ''}`}
          >
            @{node.name}
          </span>
        );
      default:
        return null;
    }
  });
}

function renderHeading(block: Extract<MarkdownBlock, { type: 'heading' }>, key: number): ReactNode {
  const className = HEADING_CLASS[block.level];
  const children = renderInlines(parseMarkdownInlines(block.text));
  if (block.level === 1) {
    return (
      <h1 key={key} className={className}>
        {children}
      </h1>
    );
  }
  if (block.level === 2) {
    return (
      <h2 key={key} className={className}>
        {children}
      </h2>
    );
  }
  if (block.level === 3) {
    return (
      <h3 key={key} className={className}>
        {children}
      </h3>
    );
  }
  return (
    <h4 key={key} className={className}>
      {children}
    </h4>
  );
}

function renderBlock(block: MarkdownBlock, key: number): ReactNode {
  switch (block.type) {
    case 'heading':
      return renderHeading(block, key);
    case 'paragraph':
      return (
        <p key={key} className="md-p">
          {renderInlines(parseMarkdownInlines(block.text))}
        </p>
      );
    case 'code_block':
      return (
        <div key={key} className="md-code-block">
          {block.lang && <div className="md-code-lang">{block.lang}</div>}
          <pre>
            <code>{block.code}</code>
          </pre>
        </div>
      );
    case 'table':
      return (
        <div key={key} className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>
                {block.header.map((cell, col) => (
                  <th key={col} style={{ textAlign: block.align[col] ?? 'left' }}>
                    {renderInlines(parseMarkdownInlines(cell))}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.map((cell, col) => (
                    <td key={col} style={{ textAlign: block.align[col] ?? 'left' }}>
                      {renderInlines(parseMarkdownInlines(cell))}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'list': {
      const items = block.items.map((item, itemIndex) => (
        <li key={itemIndex}>{renderInlines(parseMarkdownInlines(item))}</li>
      ));
      if (!block.ordered) {
        return (
          <ul key={key} className="md-list">
            {items}
          </ul>
        );
      }
      const listClass =
        block.listStyle === 'upper-alpha' ? 'md-list ordered alpha' : 'md-list ordered';
      return (
        <ol key={key} className={listClass}>
          {items}
        </ol>
      );
    }
    case 'blockquote':
      return (
        <blockquote key={key} className="md-quote">
          {renderInlines(parseMarkdownInlines(block.text))}
        </blockquote>
      );
    case 'hr':
      return <hr key={key} className="md-hr" />;
    default:
      return null;
  }
}

export function MarkdownContent({ content, className }: MarkdownContentProps) {
  const blocks = parseMarkdownBlocks(content);
  return (
    <div className={className ? `md-content ${className}` : 'md-content'}>
      {blocks.map((block, index) => renderBlock(block, index))}
    </div>
  );
}
