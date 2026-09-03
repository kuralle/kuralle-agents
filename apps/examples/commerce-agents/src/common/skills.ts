// Skill loading. A skill is a directory holding SKILL.md: YAML frontmatter with `name` and
// `description`, then the instructions. Kuralle discloses the catalog (name + description) in
// the prompt and returns a body through `load_skill`.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineSkill, parseSkillFrontmatter, type SkillLike } from '@kuralle-agents/core';

export function loadSkillsDir(skillsRoot: string): SkillLike[] {
  if (!existsSync(skillsRoot)) throw new Error(`skills root ${skillsRoot} does not exist`);
  const skills: SkillLike[] = [];
  for (const entry of readdirSync(skillsRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith('_')) continue;
    const path = join(skillsRoot, entry.name, 'SKILL.md');
    if (!existsSync(path)) continue;
    const parsed = parseSkillFrontmatter(readFileSync(path, 'utf8'), { path, directoryName: entry.name });
    skills.push(
      defineSkill({
        name: parsed.name,
        description: parsed.description,
        instructions: parsed.body.trim(),
        allowedTools: parsed.allowedTools,
      }),
    );
  }
  const names = skills.map((s) => s.name);
  const duplicates = names.filter((name, i) => names.indexOf(name) !== i);
  if (duplicates.length) throw new Error(`duplicate skill names: ${[...new Set(duplicates)].sort().join(', ')}`);
  return skills;
}

export function skillIndexBlock(skills: readonly SkillLike[]): string {
  if (skills.length === 0) return '(no skills installed)';
  return [...skills]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((skill) => `- \`${skill.name}\` — ${skill.description}`)
    .join('\n');
}
