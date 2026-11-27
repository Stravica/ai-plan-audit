import assert from 'node:assert/strict';
import test from 'node:test';
import { cursorLocationTable } from '../../engine/src/readers/cursor/detect.js';
import { pathForPlatform, type SupportedPlatform } from '../../engine/src/platform/paths.js';
import { withTempFolder } from '../../engine/src/test-helpers.js';
import { cursorFixtureLayout } from './cursor-fixture.js';

for (const platform of ['darwin', 'linux', 'win32'] as const satisfies readonly SupportedPlatform[]) {
  test(`Cursor fixture helper follows the ${platform} location table`, async () => {
    await withTempFolder(async (root) => {
      const layout = cursorFixtureLayout(root, platform);
      const expected = cursorLocationTable({
        platform,
        home: layout.home,
        tmpdir: layout.tmpdir,
        env: layout.env,
      })[0]?.path;
      assert.equal(layout.cursorHome, expected);
      const platformPath = pathForPlatform(platform);
      const relative = platformPath.relative(layout.root, layout.cursorHome);
      assert.ok(!relative.startsWith('..') && !platformPath.isAbsolute(relative));
    });
  });
}
