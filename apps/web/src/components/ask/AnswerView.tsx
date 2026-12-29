import type { AnswerBlock, Inline } from '../../lib/ask/answerBlocks.ts';
import { focusHref, pageForFocus } from '../../lib/focusLink.ts';
import type { FocusObject } from '../../lib/objectDetail.ts';

interface AnswerViewProps {
  blocks: AnswerBlock[];
  onOpen?: (focus: FocusObject) => void;
}

function Inlines({ nodes, onOpen }: { nodes: Inline[]; onOpen?: (focus: FocusObject) => void }) {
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

/** Renders a parsed answer. The only links are verified citations that stay inside DCAT. */
export function AnswerView({ blocks, onOpen }: AnswerViewProps) {
  return (
    <div className="space-y-3 text-sm leading-relaxed text-ink">
      {blocks.map((block, index) => {
        if (block.type === 'p') return <p key={index}><Inlines nodes={block.inline} onOpen={onOpen} /></p>;
        const Tag = block.type === 'ul' ? 'ul' : 'ol';
        return (
          <Tag key={index} className={`${block.type === 'ul' ? 'list-disc' : 'list-decimal'} space-y-1 pl-5`}>
            {block.items.map((item, itemIndex) => (
              <li key={itemIndex}><Inlines nodes={item} onOpen={onOpen} /></li>
            ))}
          </Tag>
        );
      })}
    </div>
  );
}
