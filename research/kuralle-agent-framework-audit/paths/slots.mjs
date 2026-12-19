// bun slots.mjs /path/to/dstc8-schema-guided-dialogue/{dev,test}
// Schema + previous gold state are available before prediction. Score only afterwards.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { resolveDeterministicSlots } from '../../../packages/core/src/flow/slotResolution.ts';

const dir = process.argv[2];
const read = name => JSON.parse(readFileSync(join(dir, name), 'utf8'));
const services = new Map(read('schema.json').map(service => [
  service.service_name,
  service.slots.filter(s => s.is_categorical).map(s => ({
    kind: 'enum_check', match: process.argv[3] ?? 'answer', field: s.name, values: s.possible_values,
  })),
]));
const stats = new Map();
let dialogues = 0, users = 0;
const json = readdirSync(dir).filter(name => /^dialogues_\d+\.json$/.test(name)).sort();
for (const file of json) {
  for (const dialogue of read(file)) {
    dialogues++;
    const prior = new Map();
    let requests = new Set();
    for (const turn of dialogue.turns) {
      if (turn.speaker === 'SYSTEM') {
        requests = new Set(turn.frames.flatMap(frame => frame.actions
          .filter(a => a.act === 'REQUEST').map(a => frame.service + '/' + a.slot)));
        continue;
      }
      users++;
      for (const frame of turn.frames) {
        const { service } = frame;
        const previous = prior.get(service) ?? {};
        const resolvers = services.get(service);
        const missing = resolvers.filter(r => !previous[r.field]?.length).map(r => r.field);
        const { resolved, ambiguous } = resolveDeterministicSlots({ resolvers },
          { userText: turn.utterance, state: {}, missing });
        const requested = missing.filter(field => requests.has(service + '/' + field));
        const scoped = resolveDeterministicSlots({ resolvers },
          { userText: turn.utterance, state: {}, missing: requested }).resolved;
        const gold = frame.state.slot_values;
        const domain = service.split('_')[0];
        for (const group of [domain, 'TOTAL']) {
          if (!stats.has(group)) stats.set(group, {
            frames:0, newFields:0, candidates:0, positives:0, correct:0, wrong:0, spurious:0,
            abstained:0, ambiguous:0, asked:0, askedCorrect:0, askedWrong:0, requestedCandidates:0, scopedCorrect:0, scopedWrong:0,
          });
          const s = stats.get(group);
          s.frames++;
          s.newFields += Object.keys(gold).filter(k => !previous[k]?.length && gold[k].length).length;
          s.ambiguous += ambiguous.length;
          for (const field of missing) {
            const expected = gold[field] ?? [];
            const asked = requests.has(service + '/' + field);
            s.candidates++;
            if (asked) {
              s.requestedCandidates++;
              if (Object.hasOwn(scoped, field)) {
                if (expected.includes(scoped[field])) s.scopedCorrect++;
                else s.scopedWrong++;
              }
            }
            if (expected.length) {
              s.positives++;
              if (asked) s.asked++;
            }
            if (!Object.hasOwn(resolved,field)) {
              s.abstained++;
              continue;
            }
            if (expected.includes(resolved[field])) {
              s.correct++;
              if (asked) s.askedCorrect++;
            } else {
              if (expected.length) s.wrong++;
              else s.spurious++;
              if (asked) s.askedWrong++;
            }
          }
        }
        prior.set(service, gold);
      }
    }
  }
}
console.error({files: json.length, dialogues, users});
console.log(['domain', ...Object.keys(stats.get('TOTAL'))].join(','));
for (const [domain, counts] of [...stats].sort()) console.log([domain,...Object.values(counts)].join(','));
