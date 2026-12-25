import * as path from 'path';
import { buildDepTreeFromFiles } from '../lib';

const fixture = path.join(__dirname, 'fixtures', 'groups-version-overwrite');

test('includeDev=false keeps only Main group versions', async () => {
  const tree = await buildDepTreeFromFiles(
    fixture,
    'paket.dependencies',
    'paket.lock',
    false,
  );
  expect(tree.dependencies['Newtonsoft.Json'].version).toBe('12.0.3');
  expect(tree.dependencies['FluentAssertions.Json']).toBeUndefined();
});

test('includeDev=true does not overwrite Main group versions with dev group versions', async () => {
  const tree = await buildDepTreeFromFiles(
    fixture,
    'paket.dependencies',
    'paket.lock',
    true,
  );
  expect(tree.dependencies['Newtonsoft.Json'].version).toBe('12.0.3');
  expect(tree.dependencies['FluentAssertions.Json'].version).toBe('6.1');
  expect(
    tree.dependencies['FluentAssertions.Json'].dependencies['FluentAssertions']
      .version,
  ).toBe('8.11');
  expect(
    tree.dependencies['FluentAssertions.Json'].dependencies['Newtonsoft.Json']
      .version,
  ).toBe('13.0.4');
});
