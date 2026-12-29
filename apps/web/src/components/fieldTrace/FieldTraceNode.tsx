import { memo } from 'react';
import { Handle, Position } from '@xyflow/react';
import type { NodeProps } from '@xyflow/react';
import type { FieldFlowNode } from '../../lib/fieldTraceFlow.ts';

const KIND_LABELS = { dlo: 'DLO', dmo: 'DMO', insight: 'INSIGHT', segment: 'SEGMENT', unknown: 'NOT IN SNAPSHOT' } as const;

const ROLE_RING: Record<FieldFlowNode['data']['role'], string> = {
  start: 'border-brand bg-brand-soft ring-2 ring-brand/30',
  upstream: 'border-line bg-surface',
  downstream: 'border-line bg-surface',
};

export const FieldTraceNodeComponent = memo(function FieldTraceNodeComponent({ data }: NodeProps<FieldFlowNode>) {
  return (
    <div
      className={`h-full w-full rounded-lg border px-3 py-2 shadow-panel ${ROLE_RING[data.role]}`}
      title={data.stopReason ?? `${data.object}.${data.field}`}
    >
      <Handle type="target" position={Position.Left} className="!size-2 !border-line-strong !bg-surface" />
      <div className="flex items-center justify-between gap-2">
        <span className="label-xs min-w-0 truncate">{KIND_LABELS[data.kind]}</span>
        {data.role === 'start' ? <span className="shrink-0 whitespace-nowrap text-xs font-semibold text-brand">TRACED FIELD</span> : null}
        {data.stopReason ? <span className="shrink-0 whitespace-nowrap text-xs font-medium text-ink-faint" aria-label="The trace ends here">ENDS HERE</span> : null}
      </div>
      <p className="mono mt-0.5 truncate text-sm font-semibold text-ink">{data.field}</p>
      <p className="mono truncate text-xs text-ink-soft">{data.object}</p>
      <Handle type="source" position={Position.Right} className="!size-2 !border-line-strong !bg-surface" />
    </div>
  );
});
