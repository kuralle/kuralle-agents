import type { FlowNode, FlowState } from '../types/flow.js';
import type { StreamPart } from '../types/stream.js';
import { renderInstructions } from './nodeBuilders.js';
import { isCollectNode, isDecideNode } from './nodeKinds.js';

export async function emitInteractiveOnNodeEnter(
  node: FlowNode,
  state: FlowState,
  emit: (part: StreamPart) => void,
): Promise<void> {
  if (!(isCollectNode(node) || isDecideNode(node)) || !node.choices?.length) {
    return;
  }
  let prompt = '';
  try {
    const instructions = node.kind === 'decide' ? node.instructions : node.instructions?.([], state);
    if (instructions) prompt = await renderInstructions(instructions, state);
  } catch {
    // The choice buttons remain usable when their optional label fails.
  }
  emit({
    channel: 'internal',
    type: 'interactive',
    payload: {
      nodeId: node.id,
      options: node.choices,
      prompt,
    },
  });
}
