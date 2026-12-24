import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSkillFrontmatter, scanSkills, skillRootCandidates } from '../lib/skills-scan.js';

test('parseSkillFrontmatter reads name, description and block scalars', () => {
  const inline = parseSkillFrontmatter('---\nname: demo-skill\ndescription: "一句话说明"\n---\n# body');
  assert.deepEqual(inline, { name: 'demo-skill', description: '一句话说明', whenToUse: '' });

  // 块标量标记不属于正文
  const block = parseSkillFrontmatter('---\nname: block-skill\ndescription: >\n  第一段\n  第二段\n---\n');
  assert.equal(block.name, 'block-skill');
  assert.equal(block.description.startsWith('>'), false);
  assert.equal(block.description.includes('第一段'), true);

  assert.equal(parseSkillFrontmatter('no frontmatter'), null);
  assert.equal(parseSkillFrontmatter('---\ndescription: 没有名字\n---'), null);
});

test('scanSkills merges roots, dedupes by name and skips non-skill dirs', async t => {
  const home = await mkdtemp(join(tmpdir(), 'skills-scan-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const projectRoot = join(home, '.dsh', 'skills');
  const userRoot = join(home, '.agents', 'skills');
  await mkdir(join(projectRoot, 'alpha'), { recursive: true });
  await mkdir(join(projectRoot, 'not-a-skill'), { recursive: true });
  await mkdir(join(userRoot, 'alpha'), { recursive: true });
  await mkdir(join(userRoot, 'beta'), { recursive: true });
  await writeFile(join(projectRoot, 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: 项目版\n---\n');
  await writeFile(join(userRoot, 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: 用户版\n---\n');
  await writeFile(join(userRoot, 'beta', 'SKILL.md'), '---\nname: beta\ndescription: 用户技能\nwhenToUse: 需要时\n---\n');

  const list = await scanSkills({ env: {}, home });
  assert.deepEqual(list.map(item => item.name), ['alpha', 'beta']);
  // 先出现的根胜出
  assert.equal(list.find(item => item.name === 'alpha').description, '项目版');
  assert.equal(list.find(item => item.name === 'alpha').source, 'project');
  assert.equal(list.find(item => item.name === 'beta').source, 'user');
});

test('skillRootCandidates marks dsh-next-home as bundled and project as project', () => {
  const bundled = skillRootCandidates({ DSH_HOME: 'C:/Users/x/dsh-next-home' }, 'C:/Users/x');
  assert.equal(bundled[0].source, 'bundled');
  const project = skillRootCandidates({ DSH_HOME: 'C:/work/.dsh' }, 'C:/Users/x');
  assert.equal(project[0].source, 'project');
});
