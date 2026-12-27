import { expect, test } from '@playwright/test';

test('shows indexed call changes and opens both saved sources', async ({ page, request }) => {
  const versions = await request.get('/api/atlas?op=versions');
  await expect(versions).toBeOK();
  const { versions: commits } = (await versions.json()) as {
    versions: { sha: string; parents: string[] }[];
  };
  expect(commits).toHaveLength(2);
  const head = commits.find((commit) => commit.parents.length === 1);
  const base = head && commits.find((commit) => commit.sha === head.parents[0]);
  if (!head || !base) throw new Error('Expected the indexed demo commit and its parent.');
  const query = new URLSearchParams({ atlas: '1', a: base.sha, b: head.sha });

  await page.goto(`/?${query}`);
  await page.getByRole('button', { name: '搜索', exact: true }).click();
  const search = page.getByRole('searchbox', { name: '符号或文件' });
  await search.fill('demo::choose');
  await search.press('Enter');
  const results = page.getByRole('complementary', { name: '搜索' });
  await results.getByRole('button', { name: '关系图 demo::choose()', exact: true }).click();

  const evidence = page.getByRole('complementary', { name: '证据' });
  await expect(evidence.getByRole('heading', { name: /^demo::choose/ })).toBeVisible();
  const removedCall = evidence.getByRole('button', { name: /demo::choose.*demo::alpha/ });
  const addedCall = evidence.getByRole('button', { name: /demo::choose.*demo::beta/ });
  await expect(removedCall).toContainText('移除调用');
  await expect(addedCall).toContainText('新增调用');
  const diffTrigger = evidence.getByRole('button', { name: '源码 Diff', exact: true });
  await diffTrigger.click();

  const source = page.getByRole('dialog', { name: '源码' });
  const before = source.getByRole('button', { name: new RegExp(`^A · ${base.sha.slice(0, 9)}.*main\\.cpp:5:`) });
  const after = source.getByRole('button', { name: new RegExp(`^B · ${head.sha.slice(0, 9)}.*main\\.cpp:5:`) });
  const line = source.locator('.editor .view-line').filter({ hasText: /\bint\s+choose\s*\(/ });
  await before.click();
  await expect(line).toContainText(/\breturn\s+(?:demo::)?alpha\s*\(\s*\)/);
  await after.click();
  await expect(line).toContainText(/\breturn\s+(?:demo::)?beta\s*\(\s*\)/);
  await source.getByRole('button', { name: 'Diff', exact: true }).click();
  await expect(source.getByLabel('Saved source comparison')).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(source).toBeHidden();
  await expect(diffTrigger).toBeFocused();
  await page.getByRole('button', { name: '上一级', exact: true }).click();
  await expect(evidence).toBeHidden();
  await expect(page.getByRole('navigation', { name: '地图工具' })).toBeVisible();
});
