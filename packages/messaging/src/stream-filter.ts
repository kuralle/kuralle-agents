import type { StreamPart } from '@kuralle-agents/core';

type Part<T extends StreamPart['type']> = Extract<StreamPart, { type: T }>;

export const filterStreamParts = {
  textDelta: (p: StreamPart): p is Part<'text-delta'> => p.type === 'text-delta',
  toolCall: (p: StreamPart): p is Part<'tool-call'> => p.type === 'tool-call',
  toolResult: (p: StreamPart): p is Part<'tool-result'> => p.type === 'tool-result',
  handoff: (p: StreamPart): p is Part<'handoff'> => p.type === 'handoff',
  turnEnd: (p: StreamPart): p is Part<'turn-end'> => p.type === 'turn-end',
  done: (p: StreamPart): p is Part<'done'> => p.type === 'done',
  errorEvent: (p: StreamPart): p is Part<'error'> => p.type === 'error',
  interrupted: (p: StreamPart): p is Part<'interrupted'> => p.type === 'interrupted',
  paused: (p: StreamPart): p is Part<'paused'> => p.type === 'paused',
} as const;
