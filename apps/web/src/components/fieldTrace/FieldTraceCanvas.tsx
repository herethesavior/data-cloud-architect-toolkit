import { useMemo } from 'react';
import { Background, BackgroundVariant, Controls, ReactFlow } from '@xyflow/react';
import type { FieldTrace } from '@dcat/exporters';
import { buildFieldTraceFlow } from '../../lib/fieldTraceFlow.ts';
import { FieldTraceNodeComponent } from './FieldTraceNode.tsx';

// Module-level so React Flow never sees a new nodeTypes object between renders.
const nodeTypes = { fieldRef: FieldTraceNodeComponent };

const ariaLabelConfig = {
  'node.a11yDescription.default': 'Field in the trace. Use the hop-by-hop list below for the full text.',
};

/** Read-only left-to-right picture of a field trace: sources on the left, the traced field in the middle, consumers on the right. */
export function FieldTraceCanvas({ trace }: { trace: FieldTrace }) {
  const { nodes, edges } = useMemo(() => buildFieldTraceFlow(trace), [trace]);
  return (
    <div
      className="h-[26rem] min-h-72 w-full overflow-hidden rounded-lg border border-line bg-surface-alt"
      role="region"
      aria-label="Field trace diagram"
    >
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        fitView
        fitViewOptions={{ padding: 0.18, maxZoom: 1 }}
        minZoom={0.2}
        maxZoom={1.75}
        nodesConnectable={false}
        nodesDraggable={false}
        elementsSelectable={false}
        deleteKeyCode={null}
        zoomOnDoubleClick={false}
        proOptions={{ hideAttribution: false }}
        ariaLabelConfig={ariaLabelConfig}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1.2} color="var(--color-line-strong)" />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  );
}
