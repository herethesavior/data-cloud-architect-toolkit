import type { AnswerBlock, Inline } from '../../lib/ask/answerBlocks.ts';
import type { EvidenceRef } from '../../lib/ask/citations.ts';
import { focusHref, pageForFocus } from '../../lib/focusLink.ts';
import type { FocusObject } from '../../lib/objectDetail.ts';
import { Icon } from '../Icon.tsx';
import { CopyButton } from '../ui/index.ts';

/** The page for a record that was read live, once the snapshot has it. Null while it has not loaded yet. */
export type ResolveLive = (ref: EvidenceRef) => FocusObject | null;

interface AnswerViewProps {
  blocks: AnswerBlock[];
  onOpen?: (focus: FocusObject) => void;
  resolveLive?: ResolveLive;
}

interface InlineProps {
  nodes: Inline[];
  onOpen?: (focus: FocusObject) => void;
  resolveLive?: ResolveLive;
}

function Inlines({ nodes, onOpen, resolveLive }: InlineProps) {
  return (
    <>
      {nodes.map((node, index) => {
        switch (node.type) {
          case 'bold':
            return <strong key={index} className="font-semibold text-ink">{node.text}</strong>;
          case 'code':
            return <code key={index} className="mono rounded bg-surface-alt px-1 py-0.5 text-[0.85em] text-ink">{node.text}</code>;
          case 'cite': {
            const href = focusHref(pageForFocus(node.focus), node.focus);
            return (
              <a
                key={index}
                href={href}
                className="mx-0.5 inline-flex items-center rounded-md border border-brand/25 bg-brand-soft px-1.5 py-0.5 text-[0.85em] font-medium text-brand no-underline hover:border-brand"
                title={`Open ${node.label} (verified against this snapshot)`}
                onClick={(event) => {
                  if (!onOpen || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                  event.preventDefault();
                  onOpen(node.focus);
                }}
              >
                {node.label}
              </a>
            );
          }
          case 'live': {
            // Read straight from the org. It has a page to open only once the inventory has loaded it.
            const focus = resolveLive?.(node.ref) ?? null;
            const badge = <span className="ml-1 rounded bg-brand/15 px-1 text-[0.75em] font-semibold uppercase tracking-wide">live</span>;
            if (focus) {
              return (
                <a
                  key={index}
                  href={focusHref(pageForFocus(focus), focus)}
                  className="mx-0.5 inline-flex items-center rounded-md border border-brand/25 bg-brand-soft px-1.5 py-0.5 text-[0.85em] font-medium text-brand no-underline hover:border-brand"
                  title={`Open ${node.label}. It was read straight from your org and has now loaded.`}
                  onClick={(event) => {
                    if (!onOpen || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                    event.preventDefault();
                    onOpen(focus);
                  }}
                >
                  {node.label}{badge}
                </a>
              );
            }
            return (
              <span
                key={index}
                className="mx-0.5 inline-flex items-center rounded-md border border-dashed border-brand/40 bg-brand-soft/60 px-1.5 py-0.5 text-[0.85em] font-medium text-ink-soft"
                title="Read straight from your org. It has no page to open yet: it opens here once the inventory has loaded it."
              >
                {node.label}{badge}
              </span>
            );
          }
          case 'unverified':
            return (
              <span
                key={index}
                className="mx-0.5 inline-flex items-center rounded-md border border-dashed border-warning/60 bg-warning-soft px-1.5 py-0.5 text-[0.85em] text-ink-soft"
                title="DCAT could not find this in the snapshot, or no lookup returned it for this answer. Do not rely on it."
              >
                unverified: {node.label}
              </span>
            );
          default:
            // Plain text is rendered as a React text node, so any markup in it is shown, never executed.
            return <span key={index}>{node.text}</span>;
        }
      })}
    </>
  );
}

const ALIGN = { left: 'text-left', right: 'text-right', center: 'text-center' } as const;

function Block({ block, onOpen, resolveLive }: { block: AnswerBlock; onOpen?: (focus: FocusObject) => void; resolveLive?: ResolveLive }) {
  switch (block.type) {
    case 'p':
      return <p><Inlines resolveLive={resolveLive} nodes={block.inline} onOpen={onOpen} /></p>;
    case 'heading':
      return (
        <p role="heading" aria-level={block.level + 3} className={block.level === 1 ? 'pt-1 text-base font-semibold text-ink' : 'pt-1 text-sm font-semibold text-ink'}>
          <Inlines resolveLive={resolveLive} nodes={block.inline} onOpen={onOpen} />
        </p>
      );
    case 'ul':
    case 'ol': {
      const Tag = block.type === 'ul' ? 'ul' : 'ol';
      return (
        <Tag className={`${block.type === 'ul' ? 'list-disc' : 'list-decimal'} space-y-1 pl-5 marker:text-ink-faint`}>
          {block.items.map((item, index) => <li key={index}><Inlines resolveLive={resolveLive} nodes={item} onOpen={onOpen} /></li>)}
        </Tag>
      );
    }
    case 'quote':
      return <blockquote className="border-l-2 border-brand/40 pl-3 text-ink-soft"><Inlines resolveLive={resolveLive} nodes={block.inline} onOpen={onOpen} /></blockquote>;
    case 'hr':
      return <hr className="border-line" />;
    case 'code':
      return (
        <figure className="overflow-hidden rounded-lg border border-line bg-surface-alt">
          <figcaption className="flex items-center justify-between gap-2 border-b border-line px-3 py-1 text-xs text-ink-faint">
            <span className="uppercase tracking-wide">{block.lang}</span>
            <CopyButton value={block.text} label="Copy" icon="copy" className="px-1.5 py-0.5 text-xs" />
          </figcaption>
          {/* Preformatted, never wrapped: ASCII diagrams and aligned columns depend on it. */}
          <pre className="overflow-x-auto p-3 text-compact text-ink" tabIndex={0} aria-label={`${block.lang || 'Text'} block`}>
            <code className="mono !text-compact">{block.text}</code>
          </pre>
        </figure>
      );
    case 'table':
      return (
        <div className="overflow-x-auto rounded-lg border border-line" tabIndex={0} role="region" aria-label="Table">
          <table className="w-full min-w-max border-collapse text-compact">
            <thead className="bg-surface-alt">
              <tr>
                {block.header.map((cell, column) => (
                  <th key={column} scope="col" className={`${ALIGN[block.align[column] ?? 'left']} whitespace-nowrap border-b border-line px-3 py-2 text-xs font-semibold text-ink`}>
                    <Inlines resolveLive={resolveLive} nodes={cell} onOpen={onOpen} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={rowIndex} className="border-b border-line last:border-0 even:bg-surface-alt/50">
                  {block.header.map((_, column) => (
                    <td key={column} className={`${ALIGN[block.align[column] ?? 'left']} px-3 py-2 align-top`}>
                      <Inlines resolveLive={resolveLive} nodes={row[column] ?? []} onOpen={onOpen} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {block.truncated ? <p className="border-t border-line px-3 py-1.5 text-xs text-ink-faint">Only the first {block.rows.length} rows are shown.</p> : null}
        </div>
      );
    case 'flow':
      return (
        <ol aria-label="Flow" className="flex flex-wrap items-center gap-x-1.5 gap-y-2">
          {block.steps.map((step, index) => (
            <li key={index} className="flex items-center gap-1.5">
              <span className="rounded-lg border border-line bg-surface-alt px-2.5 py-1 text-compact font-medium text-ink"><Inlines resolveLive={resolveLive} nodes={step} onOpen={onOpen} /></span>
              {index < block.steps.length - 1 ? <><Icon name="arrowRight" size={14} className="text-ink-faint" /><span className="sr-only">then</span></> : null}
            </li>
          ))}
        </ol>
      );
  }
}

/** Renders a parsed answer. The only links are verified citations that stay inside DCAT. */
export function AnswerView({ blocks, onOpen, resolveLive }: AnswerViewProps) {
  return (
    <div className="space-y-3 text-sm leading-6 text-ink">
      {blocks.map((block, index) => <Block key={index} block={block} onOpen={onOpen} resolveLive={resolveLive} />)}
    </div>
  );
}
