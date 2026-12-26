import { createInterface } from 'node:readline/promises';
import { openShop } from './agent.js';

const { diary, runtime } = openShop();
const terminal = createInterface({ input: process.stdin, output: process.stdout });
const sessionId = crypto.randomUUID();

terminal.setPrompt('\nyou   > ');
terminal.prompt();
for await (const input of terminal) {
  const turn = runtime.run({ sessionId, input });
  for await (const part of turn.events) {
    if (part.type === 'tool-call') console.log('  call  ', part.payload.toolName, JSON.stringify(part.payload.args));
    if (part.type === 'tool-result') console.log('  result', JSON.stringify(part.payload.result));
  }
  console.log('agent >', (await turn).text);
  terminal.prompt();
}
console.log('\ndiary:', diary);
