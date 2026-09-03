// One tool call's product: `text` for the model, `events` for the host. `status: 'blocked'`
// names a gate that held the call; `status: 'error'` marks a failure.

export type HostEventName = 'ui' | 'cart_update' | 'change_update' | 'progress';

export interface HostEvent {
  name: HostEventName;
  data: Record<string, unknown>;
}

export interface ToolOutcome {
  text: string;
  status?: 'blocked' | 'error';
  gate?: string;
  events?: HostEvent[];
}

export function outcomeOk(text: string, events: HostEvent[] = []): ToolOutcome {
  return { text, events };
}

export function outcomeError(text: string): ToolOutcome {
  return { text, status: 'error' };
}

export function outcomeHeld(gate: string, text: string): ToolOutcome {
  return { text, status: 'blocked', gate };
}

export function refused(outcome: ToolOutcome): boolean {
  return outcome.status !== undefined;
}

export function uiEvent(component: string, payload: Record<string, unknown>): HostEvent {
  return { name: 'ui', data: { component, payload } };
}

export function cartUpdateEvent(cart: Record<string, unknown>): HostEvent {
  return { name: 'cart_update', data: { cart } };
}

export function changeUpdateEvent(change: Record<string, unknown>): HostEvent {
  return { name: 'change_update', data: { change } };
}

export function progressEvent(message: string, tool?: string): HostEvent {
  return { name: 'progress', data: tool ? { message, tool } : { message } };
}
