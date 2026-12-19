import { describe, it, expect } from 'bun:test';
import type { ChoiceOption, StreamPart } from '@kuralle-agents/core';
import {
  InMemoryWindowStore,
  OutboundPipeline,
  StreamMapper,
  windowGuard,
  type InteractiveMessage,
  type PlatformClient,
  type ResponseMapper,
} from '@kuralle-agents/messaging';
import type { ChannelPolicy } from '../src/policy.js';
import { renderChoices, interactiveRenderer } from '../src/interactive-renderer.js';

function opts(count: number, labelPrefix = 'Opt'): ChoiceOption[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `id-${i + 1}`,
    label: `${labelPrefix} ${i + 1}`,
  }));
}

describe('render_picks_buttons_then_list', () => {
  it('renders 3 options as buttons', () => {
    const msg = renderChoices(opts(3), 'Pick one');
    expect(msg.type).toBe('buttons');
    expect(msg.action.type).toBe('buttons');
    if (msg.action.type !== 'buttons') throw new Error('expected buttons action');
    expect(msg.action.buttons).toHaveLength(3);
    expect(msg.body).toBe('Pick one');
  });

  it('renders 6 options as a list with 6 rows', () => {
    const msg = renderChoices(opts(6), 'Choose');
    expect(msg.type).toBe('list');
    expect(msg.action.type).toBe('list');
    if (msg.action.type !== 'list') throw new Error('expected list action');
    const rows = msg.action.sections[0]!.rows;
    expect(rows).toHaveLength(6);
    expect(msg.action.button).toBe('Choose');
  });
});

describe('renderer_rejects_over_limit', () => {
  it('throws when more than 10 options', () => {
    expect(() => renderChoices(opts(11), 'Too many')).toThrow(
      /too many options \(max 10 list rows\)/,
    );
  });

  it('throws when a button title exceeds 20 characters', () => {
    const options: ChoiceOption[] = [
      { id: 'a', label: 'A'.repeat(21) },
      { id: 'b', label: 'OK' },
    ];
    expect(() => renderChoices(options, 'Pick')).toThrow(/button title.*exceeds 20/);
  });

  it('throws when a list row title exceeds 24 characters', () => {
    const options: ChoiceOption[] = Array.from({ length: 5 }, (_, i) => ({
      id: `id-${i}`,
      label: i === 0 ? 'L'.repeat(25) : `Row ${i}`,
    }));
    expect(() => renderChoices(options, 'List')).toThrow(/list row title.*exceeds 24/);
  });
});

/** Map one turn the way the router does, with a policy that marks what it rendered. */
async function sendTurn(parts: StreamPart[], responseMapper?: ResponseMapper): Promise<string[]> {
  const sent: string[] = [];
  const record = (line: string) => {
    sent.push(line);
    return Promise.resolve({ messageId: 'm', threadId: 't', timestamp: new Date() });
  };
  const platform = {
    platform: 'whatsapp',
    formatConverter: { toPlatformFormat: (text: string) => text },
    sendText: (_to: string, text: string) => record(`text: ${text}`),
    sendInteractive: (_to: string, menu: InteractiveMessage) => record(`menu: ${menu.body}`),
  } as unknown as PlatformClient;
  const policy = {
    channel: 'whatsapp',
    renderInteractive: (options: ChoiceOption[], prompt: string) =>
      renderChoices(options, `${prompt} (by policy)`),
  } as ChannelPolicy;
  const windowStore = new InMemoryWindowStore();
  await windowStore.recordInbound('t', new Date());
  await new StreamMapper().mapParts(parts, platform, 't', {
    pipeline: new OutboundPipeline([interactiveRenderer([policy]), windowGuard], platform),
    windowStore,
    sessionId: 's',
    responseMapper,
  });
  return sent;
}

const text = (delta: string): StreamPart => ({ channel: 'client', type: 'text-delta', payload: { id: 't', delta } });
const menu = (prompt: string): StreamPart => ({
  channel: 'internal', type: 'interactive', payload: { nodeId: prompt, options: opts(2), prompt },
});

describe('interactiveRenderer', () => {
  it('sends the text of a turn and then one menu, rendered by the channel policy', async () => {
    expect(await sendTurn([text('Your order shipped.'), menu('Anything else?')])).toEqual([
      'text: Your order shipped.',
      'menu: Anything else? (by policy)',
    ]);
  });

  it('renders the menu the flow ended on', async () => {
    expect(await sendTurn([menu('First?'), menu('Second?')])).toEqual(['menu: Second? (by policy)']);
  });

  it('keeps what a custom mapper built itself', async () => {
    const sent = await sendTurn([menu('Pick')], {
      mapResponse: async (_parts, { sendText, sendInteractive }) => {
        await sendText('Hello.');
        await sendInteractive(renderChoices(opts(2), 'My own menu'));
      },
    });
    expect(sent).toEqual(['text: Hello.', 'menu: My own menu']);
  });
});

describe('renderChoices flow and url', () => {
  it('renders a flow option', () => {
    const msg = renderChoices(
      [{ id: 'flow-1', label: 'Start', flow: { flowId: 'F1', cta: 'Open' } }],
      'Flow prompt',
    );
    expect(msg.type).toBe('flow');
    if (msg.action.type !== 'flow') throw new Error('expected flow action');
    expect(msg.action.flowId).toBe('F1');
  });

  it('renders url options as buttons (cta-style mapping)', () => {
    const msg = renderChoices(
      [{ id: 'link-1', label: 'Visit', url: 'https://example.com' }],
      'Go',
    );
    expect(msg.type).toBe('buttons');
    if (msg.action.type !== 'buttons') throw new Error('expected buttons');
    expect(msg.action.buttons).toHaveLength(1);
  });
});
