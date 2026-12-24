"use client";

import { Handle, Position } from 'reactflow';
import useGraphStore from '../store/graphStore';
import { SimulationBadge, GenerationTag } from './SimulationBadge';

export default function AnalysisNode({ id, data, selected }) {
  const deleteNode = useGraphStore((s) => s.deleteNode);
  const reactions = Array.isArray(data?.reactions) ? data.reactions : [];

  return (
    <div className={`perspective-node analysis-node ${selected ? 'selected' : ''}`}>
      <div className="node-header">
        <span className="node-icon">🧠</span>
        <span className="node-type-label">Analysis</span>
        <SimulationBadge data={data} />
        <button
          className="node-delete-btn"
          onClick={(e) => {
            e.stopPropagation();
            deleteNode(id);
          }}
          title="Delete node"
          aria-label="Delete node"
        >
          ×
        </button>
      </div>

      <div className="node-title">{data.label || 'Analysis'}</div>
      {(data.summary || data.description) && (
        <div className="node-description">{data.summary || data.description}</div>
      )}

      {reactions.length > 0 && (
        <div className="node-scroll nowheel nodrag">
          <div className="node-analysis-list">
            {reactions.map((item, idx) => (
              <div key={`${item.persona}-${idx}`} className="node-analysis-item">
                <span className="node-analysis-persona">{item.persona}:</span> <GenerationTag item={item} /> {item.reaction}
              </div>
            ))}
          </div>
        </div>
      )}

      <Handle type="target" position={Position.Top} id="in" isConnectable={false} className="handle-quiet" />
    </div>
  );
}
